// routes/adminRoutes.js
// =============================================================================
// AZAMAN V4 — ADMIN ROUTES (Consolidated Command Center)
//
// ALL routes require both `protect` (JWT) AND `adminOnly` (role check).
// This is the single entry point for all admin functionality.
//
// Mounted at /api/admin in server.js
// =============================================================================

const logger = require('../src/config/logger');
const { Prisma } = require('@prisma/client');
const ledger = require('../services/ledgerService');
const {
    verifyAndClaimTotp,
    sendTotpFailure,
    sendTotpUnavailable,
    TOTP_CODES,
} = require('../src/services/totpStepClaimService');

const _exact = (n) => (n instanceof Prisma.Decimal ? n.toFixed(8) : Number(n).toFixed(8));
const express = require('express');
const router = express.Router();
const adminController = require('../controllers/adminController');
const profitBreakdownController = require('../controllers/adminProfitBreakdownController');
const { protect, adminOnly } = require('../middleware/authMiddleware');
const { requireEffectivePermission, requireEffectiveAdminRole } = require('../middleware/requireEffectivePermission');
const { requireAdminProof } = require('../middleware/requireAdminProof');
const { authorizeAdminImpersonation } = require('../middleware/requirePermission');
const adminReconciliationController = require('../controllers/adminReconciliationController');
const { idempotency } = require('../middleware/idempotency');
const { validate } = require('../middleware/validate');
const {
    approveKycSchema,
    rejectKycSchema,
    banUserSchema,
    forceReleaseSchema,
} = require('../services/validation/financialSchemas');

// ═══════════════════════════════════════════════════════════════════════════════
// SECURITY: ALL admin routes require BOTH protect + adminOnly
// ═══════════════════════════════════════════════════════════════════════════════
router.use(protect);
router.use(adminOnly);

const memberNotices = require('../controllers/memberNoticeController');
router.post('/announcements/preview', requireEffectivePermission('platform.settings'), memberNotices.previewAnnouncement);
router.post('/announcements', requireEffectivePermission('platform.settings'), requireAdminProof(), memberNotices.publishAnnouncement);

// ─── THE CALLER'S OWN ADMIN RIGHTS ───────────────────────────────────────────
// GET /api/admin/me/permissions — the caller's effective admin role and the
// permissions it holds, resolved exactly as requireEffectivePermission does
// (AdminRoleAssignment + the live User row, never the token's role claim).
// Nothing returned this before, so the admin portal could not tell which
// actions the server would allow. '*' means every permission.
router.get('/me/permissions', async (req, res) => {
    const rbac = require('../controllers/adminRbacController');
    let role;
    try {
        role = await rbac.resolveEffectiveAdminRole(req.app.get('prisma'), req.user.id);
    } catch (err) {
        logger.error({ err }, '[admin/me/permissions] effective-role resolution failed');
        return res.status(503).json({ success: false, message: 'Authorization check unavailable. Try again.' });
    }
    if (!role) {
        return res.status(403).json({
            success: false,
            message: 'Your admin role could not be verified against the authoritative role source.',
            role: null,
            permissions: [],
        });
    }
    return res.json({ success: true, role, permissions: rbac.permissionsForAdminRole(role) });
});

// ─── PLATFORM OVERVIEW ───────────────────────────────────────────────────────
router.get('/stats', requireEffectivePermission('reports.view'), adminController.getPlatformStats);
// This one shows Azaman's own balances, so the servers' right is not enough.
router.get('/system-health', requireEffectivePermission('reports.view'), adminController.getSystemHealth);
const smsDelivery = require('../services/smsDelivery');
const recentRequests = require('../src/observability/recentRequests');
router.get('/system-health/requests', requireEffectivePermission('system.view'), recentRequests.getRequests);
router.get('/system-health/requests/:id/address', requireEffectivePermission('system.view'), recentRequests.getAddress);
router.get('/system-health/sms', requireEffectivePermission('system.view'), smsDelivery.recent);
router.post('/system-health/sms/check', requireEffectivePermission('system.view'),
    require('../middleware/rateLimitMiddleware').strictLimiter, smsDelivery.check);
router.get('/system-health/operations', requireEffectivePermission('system.view', 'reports.view'), require('../src/observability/operations').getOperations);
router.get('/system-health/traces', requireEffectivePermission('system.view', 'reports.view'), require('../src/observability/traceSummary').getSummary);
// The admin System page (read-only). The overview is the whole system on one
// answer; "attention" is the counts of work waiting for a person, each count
// given only to an admin whose role may open the page where it is handled.
router.get('/system-health/overview', requireEffectivePermission('system.view', 'reports.view'), require('../src/observability/systemView').getOverview);
router.get('/system-health/attention', requireEffectiveAdminRole(), require('../src/observability/attention').getAttention);
// ─── WP-I RECONCILIATION (read-only operator visibility) ─────────────────────
// Read-only by construction: quarantined observations and unresolved evidence
// cases are shown so they cannot stay invisible, and no route here can resolve,
// dismiss, unquarantine or manufacture a provider witness.
router.get('/reconciliation/exceptions/summary',
    requireEffectivePermission('reconciliation.view'), adminReconciliationController.summary);
router.get('/reconciliation/exceptions',
    requireEffectivePermission('reconciliation.view'), adminReconciliationController.list);
router.get('/reconciliation/quarantined',
    requireEffectivePermission('reconciliation.view'), adminReconciliationController.quarantined);
router.get('/reconciliation/stuck-deposits',
    requireEffectivePermission('reconciliation.view'), adminReconciliationController.stuckDeposits);

router.get('/profit-breakdown', requireEffectivePermission('fees.manage'), profitBreakdownController.getProfitBreakdown);

// ─── TRADE OVERSIGHT ─────────────────────────────────────────────────────────
router.get('/trades/live', requireEffectivePermission('trades.view'), adminController.getLiveTrades);
router.get('/disputes', requireEffectivePermission('disputes.view'), adminController.getAllDisputes);
router.post('/disputes/force-release', requireEffectivePermission('disputes.resolve'), requireAdminProof(), validate(forceReleaseSchema), adminController.forceRelease);
router.post('/disputes/force-cancel', requireEffectivePermission('disputes.resolve'), requireAdminProof(), validate(forceReleaseSchema), adminController.forceCancel);

// ─── REPORTS OF PEOPLE AND CONTENT ───────────────────────────────────────────
// A report can hold a private message, so reading them takes messages.view.
// Deciding one is judging a person's conduct, which users.ban already covers.
const contentReportController = require('../controllers/contentReportController');
router.get('/reports', requireEffectivePermission('messages.view'), contentReportController.list);
router.get('/reports/:id', requireEffectivePermission('messages.view'), contentReportController.open);
router.patch('/reports/:id', requireEffectivePermission('users.ban'), contentReportController.review);
// Hide the thing that was reported (and warn or ban), or put it back.
router.post('/reports/:id/act', requireEffectivePermission('users.ban'), requireAdminProof({ when: (req) => Boolean(req.body?.ban) }), contentReportController.act);
router.post('/hidden/:hideId/put-back', requireEffectivePermission('users.ban'), contentReportController.putBack);

// ─── USER MANAGEMENT ─────────────────────────────────────────────────────────
router.get('/users', requireEffectivePermission('users.view'), adminController.getUsers);
router.post('/users/:id/ban', requireEffectivePermission('users.ban', 'users.unban'), requireAdminProof(), validate(banUserSchema), adminController.banUser);
router.post('/users/:id/role', requireEffectivePermission('users.role_change'), requireAdminProof(), adminController.changeUserRole);

// ─── AZAMAN TEAM ─────────────────────────────────────────────────────────────
// Who is on the team, and as what. DEV shows "Dev" beside the name. It grants
// nothing, but it speaks for Azaman, so giving it takes the right to change
// roles. Admins follow their account's role and are not made here.
const azamanTeamController = require('../controllers/azamanTeamController');
router.get('/team', requireEffectivePermission('users.role_change'), azamanTeamController.list);
router.get('/team/refused-names', requireEffectivePermission('users.role_change'), azamanTeamController.refusedNames);
router.post('/team/find', requireEffectivePermission('users.role_change'), azamanTeamController.find);
router.post('/team/roles', requireEffectivePermission('users.role_change'), requireAdminProof(), azamanTeamController.give);
router.get('/team/numbers', requireEffectivePermission('users.role_change'), azamanTeamController.listNumbers);
router.post('/team/numbers', requireEffectivePermission('users.role_change'), requireAdminProof(), azamanTeamController.giveNumber);
router.delete('/team/:userId/roles/:role', requireEffectivePermission('users.role_change'), requireAdminProof(), azamanTeamController.remove);

// ─── SUPPORT PEOPLE ──────────────────────────────────────────────────────────
// Who may answer at the support desk, and their weekly shifts. The right opens
// the desk only, but it lets someone speak for Azaman, so it takes the right to
// change roles.
const supportPeople = require('../controllers/supportPeopleController');
router.get('/support-people', requireEffectivePermission('users.role_change'), supportPeople.list);
router.post('/support-people/find', requireEffectivePermission('users.role_change'), supportPeople.find);
router.post('/support-people', requireEffectivePermission('users.role_change'), requireAdminProof(), supportPeople.give);
router.delete('/support-people/:userId', requireEffectivePermission('users.role_change'), requireAdminProof(), supportPeople.remove);
router.post('/support-people/:userId/shifts', requireEffectivePermission('users.role_change'), supportPeople.addShift);
router.delete('/support-people/:userId/shifts/:shiftId', requireEffectivePermission('users.role_change'), supportPeople.removeShift);

// ─── KYC MANAGEMENT ──────────────────────────────────────────────────────────
router.get('/kyc/pending', requireEffectivePermission('users.view'), adminController.getPendingKyc);
router.post('/kyc/approve', requireEffectivePermission('users.kyc_approve'), requireAdminProof(), validate(approveKycSchema), adminController.approveKyc);
router.post('/kyc/reject', requireEffectivePermission('users.kyc_reject'), validate(rejectKycSchema), adminController.rejectKyc);

// ─── WITHDRAWAL MANAGEMENT ───────────────────────────────────────────────────
router.get('/withdrawals/pending', requireEffectivePermission('withdrawals.review'), adminController.getPendingWithdrawals);
router.post('/withdrawals/:id/approve', requireAdminProof(), adminController.approveWithdrawal);
router.post('/withdrawals/:id/reject', requireEffectivePermission('withdrawals.approve'), adminController.rejectWithdrawal);
// P0 (NEEDS_MANUAL_REVIEW dead-end): deterministic operator resolution of
// parked withdrawals — backend-proven eligibility, single-winner CAS.
router.post('/withdrawals/:id/resolve-review', requireEffectivePermission('withdrawals.approve'), requireAdminProof(), adminController.resolveManualReview);

// ─── CHAT INTERVENTION ───────────────────────────────────────────────────────
router.post('/chat/inject', requireEffectivePermission('messages.inject'), adminController.sendAdminMessage);

// ─── PROFIT OPERATIONS ───────────────────────────────────────────────────────
router.post('/profits/liquidate', requireEffectivePermission('fees.manage'), requireAdminProof(), adminController.liquidateProfits);

// ─── FEE PROFILES (Phase Q1) ─────────────────────────────────────────────────
const feeProfileController = require('../controllers/adminFeeProfileController');
router.get('/fee-profiles',          requireEffectivePermission('fees.manage'), feeProfileController.listFeeProfiles);
router.get('/fee-profiles/resolve',  requireEffectivePermission('fees.manage'), feeProfileController.resolveProfile);
router.post('/fee-profiles',         requireEffectivePermission('fees.manage'), feeProfileController.createFeeProfile);
router.put('/fee-profiles/:id',      requireEffectivePermission('fees.manage'), feeProfileController.updateFeeProfile);
router.delete('/fee-profiles/:id',   requireEffectivePermission('fees.manage'), feeProfileController.deactivateFeeProfile);

// ─── GLOBAL SETTINGS & FINANCIAL PARAMETERS ──────────────────────────────────
const activity = require('../services/activity/read');
const adminSettingsController = require('../controllers/adminSettingsController');
router.get('/settings',              requireEffectivePermission('platform.settings'), adminSettingsController.getSettings);
router.put('/settings',              requireEffectivePermission('platform.settings'), requireAdminProof(), adminSettingsController.updateSettings);
router.post('/users/:id/risk-tier',  requireEffectivePermission('users.risk_tier'), requireAdminProof(), adminSettingsController.setUserRiskTier);

// ─── EXPIRY WINDOWS (how long unpaid orders, stays and seats are kept) ───────
// Platform values, or one business's override (businessProfileId). Bounds and
// defaults: services/orderExpirySettingsService.js.
const adminExpiryWindowsController = require('../controllers/adminExpiryWindowsController');
router.get('/expiry-windows',      requireEffectivePermission('platform.settings'), adminExpiryWindowsController.list);
router.put('/expiry-windows/:key', requireEffectivePermission('platform.settings'), adminExpiryWindowsController.update);

// ─── MONEY SETTINGS (exact values, revisioned, isolated from /settings) ──────
// Deliberately NOT part of the legacy /settings surface above: that path coerces
// with Number(...) and overwrites a singleton with no history. These routes read
// and append revisions, validate exact decimal strings, and refuse the
// owner-resolved headline mode outright.
// `money.settings.view` / `.write` are declared in the ADMIN_ROLES catalog
// (controllers/adminRbacController.js); a permission absent from every
// specialized role is reserved to SUPER_ADMIN, so the catalog entry IS the grant.
const adminMoneySettingsController = require('../controllers/adminMoneySettingsController');
// A money-setting write changes quote TTLs, FX spreads and the step-up
// threshold for every user, so it needs a second factor, like the Fee Lab
// publish below and the other money writes. It had none.
const { require2FA } = require('../middleware/require2FA');
router.get('/money-settings',            requireEffectivePermission('money.settings.view'),  adminMoneySettingsController.getSettings);
router.get('/money-settings/:key/history', requireEffectivePermission('money.settings.view'), adminMoneySettingsController.getHistory);
// The value is checked before the second factor (precheckWrite), as the Fee
// Lab checks before it: a refused change does not use up the one-time code.
router.put('/money-settings/:key',       requireEffectivePermission('money.settings.write'), adminMoneySettingsController.precheckWrite, require2FA(), adminMoneySettingsController.updateSetting);

// ─── FEE LAB (every charge point: live values, booked revenue, volumes) ─────
// Publishing writes the values where the app reads them, in one audited
// transaction (services/feeLabService.js), so it needs a second factor too.
const adminFeeLabController = require('../controllers/adminFeeLabController');
router.get('/fee-lab',          requireEffectivePermission('fees.manage'), adminFeeLabController.getOverview);
router.get('/fee-lab/history',  requireEffectivePermission('fees.manage'), adminFeeLabController.getHistory);
router.post('/fee-lab/publish', requireEffectivePermission('fees.manage'), adminFeeLabController.precheckPublish, require2FA(), adminFeeLabController.publish);

// ─── USER DETAIL DRAWER (Phase 3) ────────────────────────────────────────────
router.get("/users/:id/detail", requireEffectivePermission('users.view'), async (req, res) => {
    const prisma = req.app.get("prisma");
    const readPrisma = req.app.get("readPrisma") || prisma;
    try {
        const userId = parseInt(req.params.id, 10);
        if (isNaN(userId)) return res.status(400).json({ success: false, message: "Invalid user ID." });

        const user = await readPrisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true, username: true, email: true, role: true, kycStatus: true,
                legalName: true, idType: true, idNumber: true, profilePictureUrl: true,
                banStatus: true, banUntil: true, strikeCount: true, cancellationAbuseCount: true,
                availableBalance: true, escrowLockedBalance: true, azmBalance: true, disputeEscrowBalance: true,
                tradesCompleted: true, completionRate: true, positiveReviews: true, negativeReviews: true,
                loyaltyTier: true, withdrawalRiskTier: true,
                loginStreak: true, lastLoginAt: true, createdAt: true, isOnline: true, lastSeenAt: true,
                country: true, phoneNumber: true, phoneVerified: true, azamanId: true, displayName: true, bio: true,
                totalVolumeUsdc: true, totalProfitUsdc: true, currentStreak: true, longestStreak: true,
                equippedCardSkin: true, onboardingCompleted: true, preferredCurrency: true,
                _count: {
                    select: {
                        tradesAsBuyer: true,
                        tradesAsVendor: true,
                        ads: true,
                        withdrawals: true,
                        transactions: true,
                        notifications: true,
                    }
                }
            }
        });

        if (!user) return res.status(404).json({ success: false, message: "User not found." });

        // Fetch related data in parallel. These selects named fields the
        // models do not have (Trade.buyerId/amountUsdc/feeUsdc/adTitle,
        // Withdrawal.amountUsdc/feeUsdc/method/destinationLabel,
        // DisputeResolution.buyerId/vendorId/resolution, Ad.userId/title/
        // pricePerUsdc), so the user record always answered 500. They now
        // read the real columns; the buyer on a trade is userId.
        const [recentTrades, recentWithdrawals, recentTransactions, recentDisputes, activeAds] = await Promise.all([
            readPrisma.trade.findMany({
                where: { OR: [{ userId }, { vendorId: userId }] },
                orderBy: { createdAt: "desc" },
                take: 10,
                select: { id: true, status: true, type: true, crypto: true, amountCrypto: true, amountFiat: true, currency: true, createdAt: true, userId: true, vendorId: true }
            }),
            readPrisma.withdrawal.findMany({
                where: { userId },
                orderBy: { createdAt: "desc" },
                take: 10,
                select: { id: true, amount: true, amountGhs: true, settlementCurrency: true, status: true, payoutMethod: true, network: true, createdAt: true }
            }),
            readPrisma.transactionHistory.findMany({
                where: { userId },
                orderBy: { createdAt: "desc" },
                take: 15,
                select: { id: true, type: true, amountUsdc: true, feeUsdc: true, status: true, createdAt: true, txHash: true }
            }),
            readPrisma.disputeResolution.findMany({
                where: { trade: { OR: [{ userId }, { vendorId: userId }] } },
                orderBy: { createdAt: "desc" },
                take: 5,
                select: { id: true, status: true, reason: true, createdAt: true, ruling: true, tradeId: true }
            }),
            readPrisma.ad.findMany({
                where: { vendorId: userId, status: "ACTIVE" },
                orderBy: { createdAt: "desc" },
                take: 5,
                select: { id: true, type: true, crypto: true, pricePerUSD: true, paymentMethod: true, status: true, createdAt: true }
            })
        ]);

        // Recent audit log entries for this user
        // From both audit logs: bans and reports are kept in one, settings in the other.
        const recentActions = (await require('../services/auditSearch').done(readPrisma, { about: userId, size: 10 })).rows
            .map(({ actorName, details, ...row }) => ({ ...row, adminName: actorName, changes: details }));

        return res.status(200).json({
            success: true,
            data: {
                user,
                recentTrades,
                recentWithdrawals,
                recentTransactions,
                recentDisputes,
                activeAds,
                recentActions
            }
        });
    } catch (error) {
        logger.error({ err: error }, "[userDetail] error");
        return res.status(500).json({ success: false, message: error.message });
    }
});
// ─── WHAT PEOPLE DID, AND WHICH DOORS REFUSED THEM (services/activity) ──────
const told = (read, failed) => async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        const found = await read(req.app.get('prisma'), req);
        if (!found) return res.status(404).json({ success: false, code: 'USER_NOT_FOUND', message: 'There is no such person.' });
        return res.json({ success: true, ...found });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        logger.error({ err }, '[admin/activity]');
        return res.status(500).json({ success: false, message: failed });
    }
};
router.get('/users/:id/activity', requireEffectivePermission('users.view'),
    told((prisma, req) => activity.activityOf(prisma, Number(req.params.id), req.query), 'The activity could not be read. Try again.'));
// One person, everything under them, and what may be wrong (services/people).
const people = require('../controllers/peopleController');
router.get('/people/find', requireEffectivePermission('users.view'), people.find);
router.get('/people/:id', requireEffectivePermission('users.view'), people.read);
router.post('/people/:id/sign-out', requireEffectivePermission('users.ban'), requireAdminProof(), people.signOut);
router.get('/refused-doors', requireEffectivePermission('audit.view'),
    told((prisma, req) => activity.refusedDoors(prisma, req.query), 'The refused doors could not be read. Try again.'));

router.get('/audit-log',             requireEffectivePermission('audit.view'), adminSettingsController.getAuditLog);

// ─── TRADE ACCOUNT VERIFICATION ──────────────────────────────────────────────
router.get('/trade-accounts/pending', requireEffectivePermission('trades.view'), async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const accounts = await prisma.tradeAccount.findMany({
            where: { adminVerificationStatus: 'PENDING', archivedAt: null },
            include: { user: { select: { id: true, username: true, email: true, role: true } } },
            orderBy: { createdAt: 'desc' },
        });
        return res.status(200).json({ success: true, accounts });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/trade-accounts/:id/approve', requireEffectivePermission('trades.account_approve'), requireAdminProof(), async (req, res) => {
    const prisma = req.app.get('prisma');
    const notificationService = req.app.get('notificationService');
    try {
        const { id } = req.params;
        const account = await prisma.tradeAccount.findUnique({
            where: { id },
            include: { user: { select: { id: true, username: true } } }
        });
        if (!account) return res.status(404).json({ success: false, message: 'Trade account not found.' });

        await prisma.tradeAccount.update({
            where: { id },
            data: { adminVerificationStatus: 'APPROVED' },
        });

        // Notify the vendor
        if (notificationService) {
            await notificationService.sendNotification({
                userId: account.userId,
                title: '✅ Trade Account Approved',
                body: `Your ${account.methodType} trade account has been verified and is ready to use.`,
                category: 'VENDOR_PRIORITY',
                actionPayload: { route: '/settings', action: 'OPEN_TRADE_ACCOUNTS' },
            });
        }

        return res.status(200).json({ success: true, message: 'Trade account approved.' });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/trade-accounts/:id/reject', requireEffectivePermission('trades.account_approve'), async (req, res) => {
    const prisma = req.app.get('prisma');
    const notificationService = req.app.get('notificationService');
    try {
        const { id } = req.params;
        const { reason } = req.body;
        const account = await prisma.tradeAccount.findUnique({
            where: { id },
            include: { user: { select: { id: true, username: true } } }
        });
        if (!account) return res.status(404).json({ success: false, message: 'Trade account not found.' });

        await prisma.tradeAccount.update({
            where: { id },
            data: { adminVerificationStatus: 'REJECTED' },
        });

        if (notificationService) {
            await notificationService.sendNotification({
                userId: account.userId,
                title: '❌ Trade Account Rejected',
                body: `Your ${account.methodType} account was not approved. ${reason || 'Please resubmit with valid details.'}`,
                category: 'VENDOR_PRIORITY',
                actionPayload: { route: '/settings', action: 'OPEN_TRADE_ACCOUNTS' },
            });
        }

        return res.status(200).json({ success: true, message: 'Trade account rejected.' });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// ─── ADMIN CREDIT (Demo: give users test USDC) ──────────────────────────────
// r42 final-audit catch: this was the LAST financial mutation mounted with NO
// durable exactly-once identity (timestamp txHash + per-attempt history.id
// ledger key — a re-clicked admin credit double-credited). It now runs under
// the shared idempotency authority with a REQUIRED client key; the txHash is
// derived from the key so the TransactionHistory identity is replay-scoped.
// §r42 P0 (review): this route is now genuinely TRANSACTION-WIRED. The
// handler builds the accepted response and transitions its claim IN_PROGRESS
// → COMMITTED inside the credit's own prisma.$transaction, requiring
// count === 1 (else the whole credit rolls back). So:
//   FinancialOperation COMMITTED ↔ the credit economics committed —
// a post-response IN_PROGRESS claim is durable proof of rollback on BOTH
// 4xx (all validation happens pre-economics) and 5xx (RELEASE policy), and
// a COMMITTED claim replays the exact stored response bytes. Non-economic
// post-commit work (emitBalanceUpdate) runs AFTER the wire in a res-silent
// phase, so a push failure can never release a committed credit.
router.post('/users/:id/credit', requireEffectivePermission('fees.manage'), requireAdminProof(), idempotency({ failurePolicy: 'RELEASE', releaseOn4xx: true }), adminController.creditUserBalance);

// ─── AUTONOMOUS PAYOUTS (Phase Q8) ──────────────────────────────────────────
router.post('/payouts/batch-process',   requireEffectivePermission('withdrawals.approve'), requireAdminProof(), adminController.batchProcessPayouts);
router.get('/payouts/settings',         requireEffectivePermission('withdrawals.review'), adminController.getPayoutSettings);
router.put('/payouts/settings',         requireEffectivePermission('withdrawals.approve'), requireAdminProof(), adminController.updatePayoutSettings);
router.get('/payouts/needs-review',     requireEffectivePermission('withdrawals.review'), adminController.getNeedsManualReview);

// ─── APP VERSION GATE (Phase Q15) ────────────────────────────────────────────
router.get('/version-gate', requireEffectivePermission('platform.settings'), async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const settings = await prisma.globalSettings.findUnique({
            where: { id: 1 },
            select: { minAppVersion: true, forceUpdateUrl: true, updateMessage: true },
        });
        return res.status(200).json({ success: true, data: settings });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

router.put('/version-gate', requireEffectivePermission('platform.settings'), async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { minAppVersion, forceUpdateUrl, updateMessage } = req.body;

        // Validate semver format (basic check)
        if (minAppVersion && !/^\d+\.\d+\.\d+$/.test(minAppVersion)) {
            return res.status(400).json({ success: false, message: 'minAppVersion must be semver (e.g., 1.2.3)' });
        }

        const updateData = {};
        if (minAppVersion) updateData.minAppVersion = minAppVersion;
        if (forceUpdateUrl) updateData.forceUpdateUrl = forceUpdateUrl;
        if (updateMessage) updateData.updateMessage = updateMessage;

        if (Object.keys(updateData).length === 0) {
            return res.status(400).json({ success: false, message: 'No fields to update' });
        }

        // It can shut everybody with an older app out, so what stood before is kept.
        const select = { minAppVersion: true, forceUpdateUrl: true, updateMessage: true };
        const settings = await prisma.$transaction(async (tx) => {
            const before = await tx.globalSettings.findUnique({ where: { id: 1 }, select });
            const after = await tx.globalSettings.update({ where: { id: 1 }, data: updateData, select });
            await require('../utils/audit').auditAct(tx, req, {
                action: 'CHANGE_LOWEST_APP_VERSION', targetType: 'SYSTEM', targetId: 'version-gate', metadata: { before, after },
            });
            return after;
        });

        logger.info(`[Admin] Version gate updated: minAppVersion=${settings.minAppVersion}`);
        return res.status(200).json({ success: true, data: settings });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// Phase Q14: Dispute Resolution
router.post('/disputes/:tradeId/resolve', requireEffectivePermission('disputes.resolve'), requireAdminProof(), async (req, res) => {
    const DisputeResolutionService = require('../services/disputeResolutionService');
    const prisma = req.app.get('prisma');
    const notificationService = req.app.get('notificationService');
    const service = new DisputeResolutionService(prisma, notificationService);

    try {
        const tradeId = parseInt(req.params.tradeId, 10);
        if (isNaN(tradeId)) {
            return res.status(400).json({ success: false, message: 'Invalid trade ID' });
        }

        const { ruling, reason, buyerPercent } = req.body;
        const adminId = req.user.id;

        // --- Phase ADMIN-CONTROL-2 FIX 6A: Dispute buyerPercent validation ---
        if (ruling === 'SPLIT') {
            const buyerPct = parseInt(buyerPercent, 10);
            if (isNaN(buyerPct) || buyerPct < 0 || buyerPct > 100) {
                return res.status(400).json({
                    success: false,
                    message: 'buyerPercent must be an integer between 0 and 100.'
                });
            }
            const isExtremeRuling = buyerPct < 5 || buyerPct > 95;
            if (isExtremeRuling && req.body.override !== true) {
                return res.status(422).json({
                    success: false,
                    code: 'EXTREME_RULING_REQUIRES_OVERRIDE',
                    message: `buyerPercent of ${buyerPct}% is an extreme ruling. If you are certain, resend with override: true in the request body.`,
                    requiresOverride: true
                });
            }
        }

        const resolution = await service.resolveDispute({
            tradeId,
            adminId,
            ruling,
            reason,
            buyerPercent: buyerPercent != null ? parseFloat(buyerPercent) : undefined,
        });

        return res.status(200).json({ success: true, data: resolution });

    } catch (error) {
        logger.error({ err: error }, '[admin.resolveDispute] error');
        const status = error.message.includes('not found') ? 404 :
                       error.message.includes('Invalid') || error.message.includes('required') ? 400 :
                       error.message.includes('already') ? 409 : 500;
        return res.status(status).json({ success: false, message: error.message });
    }
});

router.get('/disputes/resolutions', requireEffectivePermission('disputes.view'), async (req, res) => {
    const DisputeResolutionService = require('../services/disputeResolutionService');
    const prisma = req.app.get('prisma');
    const notificationService = req.app.get('notificationService');
    const service = new DisputeResolutionService(prisma, notificationService);

    try {
        const limit = Math.min(parseInt(req.query.limit || '20', 10), 50);
        const cursor = req.query.cursor || undefined;

        const resolutions = await service.getResolutionHistory({ limit, cursor });

        return res.status(200).json({ success: true, data: resolutions });
    } catch (error) {
        logger.error({ err: error }, '[admin.disputeResolutions] error');
        return res.status(500).json({ success: false, message: error.message });
    }
});

// ─── SMART ESCROW DISPUTES (2026-06-14) ──────────────────────────────────────
// protect + adminOnly are already applied globally via router.use at the top.
// What businesses confirmed as received outside Azaman, exactly, and the rows
// behind it (services/outsidePayments/totals).
const outsideFigures = (work) => async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        res.json({ success: true, ...await work(req.app.get('prisma'), req) });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        logger.error({ err }, '[admin/outside-payments]');
        return res.status(500).json({ success: false, message: 'This could not be loaded. Try again.' });
    }
    return undefined;
};
const daysAsked = ({ query }) => ({ from: query.from || undefined, to: query.to || undefined });
router.get('/outside-payments/totals', requireEffectivePermission('reports.view'), outsideFigures((db, req) =>
    require('../services/outsidePayments/totals').confirmedTotals(db, daysAsked(req))));
router.get('/outside-payments/rows', requireEffectivePermission('reports.view'), outsideFigures((db, req) =>
    require('../services/outsidePayments/totals').confirmedRows(db, { ...daysAsked(req), page: /^[0-9]{1,5}$/.test(req.query.page) ? Number(req.query.page) : 0 })));
// People who joined, businesses that joined and what was ordered, day by day.
router.get('/platform-days', requireEffectivePermission('reports.view'), outsideFigures((db, req) =>
    require('../services/platformDays').platformDays(db, { days: req.query.days })));
// Paid, the customer says, and the shop says it did not come: the longest wait first.
router.get('/outside-payments/problems', requireEffectivePermission('disputes.view'), outsideFigures((db, req) =>
    require('../services/outsidePayments/problems').openProblems(db, { page: /^[0-9]{1,5}$/.test(req.query.page) ? Number(req.query.page) : 0 })));
router.get('/outside-payments/:kind/:id/history', requireEffectivePermission('disputes.view'), outsideFigures((db, req) =>
    require('../services/outsidePayments').historyForAzaman(db, { kind: String(req.params.kind), id: String(req.params.id) })));

// Money businesses owe back to customers who paid outside Azaman, oldest first.
router.get('/outside-refunds', requireEffectivePermission('disputes.view'), async (req, res) => {
    try {
        const page = /^[0-9]{1,5}$/.test(req.query.page) ? Number(req.query.page) : 0;
        res.set('Cache-Control', 'private, no-store');
        res.json({ success: true, ...await require('../services/outsidePayments/refunds').openRefunds(req.app.get('prisma'), { page }) });
    } catch (err) {
        logger.error({ err }, '[admin/outside-refunds]');
        res.status(500).json({ success: false, message: 'The refunds could not be loaded. Try again.' });
    }
});
router.get('/escrow-disputes', requireEffectivePermission('disputes.view'), adminController.getEscrowDisputes);
router.post('/escrow-disputes/:id/assign', requireEffectivePermission('disputes.resolve'), adminController.assignEscrowDispute);
router.post('/escrow-disputes/:id/resolve', requireEffectivePermission('disputes.resolve'), requireAdminProof(), adminController.resolveEscrowDispute);

// BUSINESS KYB REVIEW (2026-06-16)
// protect + adminOnly are already applied globally via router.use at the top.
const businessKybCtrl = require('../controllers/businessKybController');
const shopReview = require('../services/shopReceipts');
function reviewAccount(action) {
    return async (req,res) => {
        res.set('Cache-Control','private, no-store');
        try {
            const result = await req.app.get('prisma').$transaction(tx => action === 'list'
                ? shopReview.queue(tx,/^[0-9]{1,6}$/.test(req.query.page) ? Number(req.query.page) : 0)
                : shopReview.approve(tx,Number(req.user.id),req.params.business,req.params.revision,action==='approve'));
            res.json({success:true,...result});
        } catch (err) {
            res.status([403,409].includes(err.status)?err.status:503).json({success:false,message:'Refresh the receiving account before continuing.'});
        }
    };
}
router.get('/shop-accounts', requireEffectivePermission('users.kyc_approve'), reviewAccount('list'));
router.post('/shop-accounts/:business/:revision/approve', requireEffectivePermission('users.kyc_approve'), requireAdminProof(), reviewAccount('approve'));
router.post('/shop-accounts/:business/:revision/revoke', requireEffectivePermission('users.kyc_reject'), reviewAccount('revoke'));

router.get('/business-kyb',                            requireEffectivePermission('users.view'), businessKybCtrl.getKybQueue);
router.post('/business-kyb/:documentId/review',        requireEffectivePermission('users.kyc_approve'), businessKybCtrl.reviewKybDocument);
router.post('/business-kyb/:bizId/approve',            requireEffectivePermission('users.kyc_approve'), requireAdminProof(), businessKybCtrl.approveBusinessKyb);
router.post('/business-kyb/:bizId/reject',             requireEffectivePermission('users.kyc_reject'), businessKybCtrl.rejectBusinessKyb);

// ─── BUSINESS MANAGEMENT (WS4, 2026-06-18) ───────────────────────────────────
// List all businesses + suspend/unsuspend. protect + adminOnly applied globally.
const businessAdminCtrl = require('../controllers/businessAdminController');
// Every verified admin role may list businesses and open one (the business
// portal's chooser loads these to look in on a business, finance admins
// included). The owner's contact details (account email) go only to a role
// holding users.view; without it they are left out and the answer carries
// contactsHidden: true (businessAdminCtrl.ownerView).
router.get('/businesses',                    requireEffectiveAdminRole(), businessAdminCtrl.getBusinesses);
router.post('/businesses/:bizId/suspend',    requireEffectivePermission('business.manage'), requireAdminProof(), businessAdminCtrl.suspendBusiness);
router.post('/businesses/:bizId/unsuspend',  requireEffectivePermission('business.manage'), requireAdminProof(), businessAdminCtrl.unsuspendBusiness);
// Marketplace banner flag (services/marketplace/featuredBusiness): the same
// back-office right as suspending a business, audit-logged.
router.put('/businesses/:bizId/featured',    requireEffectivePermission('business.manage'), businessAdminCtrl.setBusinessFeatured);
// Azaman's own testing businesses: the mark, the name, and making one.
router.put('/businesses/:bizId/testing',     requireEffectivePermission('business.manage'), requireAdminProof(), businessAdminCtrl.setBusinessTesting);
router.patch('/businesses/:bizId/name',      requireEffectivePermission('business.manage'), businessAdminCtrl.renameTestingBusiness);
router.get('/testing-businesses',            requireEffectivePermission('business.manage'), businessAdminCtrl.listTestingBusinesses);
router.post('/testing-businesses',           requireEffectivePermission('business.manage'), businessAdminCtrl.createTestingBusiness);
router.delete('/businesses/:bizId',          requireEffectivePermission('business.manage'), requireAdminProof(), businessAdminCtrl.deleteBusiness);
router.delete('/ad-posts/:id',               requireEffectivePermission('business.manage'), businessAdminCtrl.deleteAdPost);

// ─── GENERAL AUDIT LOG (append-only ledger of privileged actions) ────────────
// NOTE: the bare GET /audit-log path above maps to the settings-change log
// (adminSettingsController.getAuditLog). This distinct path serves the general
// AuditLog model written by utils/audit.js. protect + adminOnly applied globally.
// GET /api/admin/audit-log/general?page=1&limit=50&action=APPROVE_KYC&targetType=USER
router.get('/audit-log/general', requireEffectivePermission('audit.view'), adminController.getAuditLog);
// Both logs as one, by plain words, days, who did it and whom it was about.
router.get('/audit-log/search', requireEffectivePermission('audit.view'), async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        res.json({ success: true, ...await require('../services/auditSearch').done(req.app.get('prisma'), req.query) });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        logger.error({ err }, '[admin/audit-search]');
        return res.status(500).json({ success: false, message: 'The audit log could not be searched. Try again.' });
    }
    return undefined;
});

// ─── MARKETPLACE OVERSIGHT (Admin View-All Mode) ─────────────────────────────
router.get('/marketplace-businesses', requireEffectiveAdminRole(), async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const owner = businessAdminCtrl.ownerView(req);
        const { category, kybStatus, search } = req.query;
        // Every business, test ones included: an admin must see one to take it
        // down or mark it as testing. Each row carries isTesting.
        const where = {};
        if (category) where.category = category;
        if (kybStatus) where.kybStatus = kybStatus;
        const words = businessAdminCtrl.searchFor(search, owner);
        if (words) where.OR = words;

        const businesses = await prisma.businessProfile.findMany({
            where,
            include: {
                user: { select: { ...owner.select, role: true } },
                locations: { select: { id: true, label: true, city: true } },
                _count: {
                    select: {
                        followers: true,
                        adPosts: true,
                        dineInTabs: true,
                        reservations: true,
                        transitTrips: true,
                        showcase: true,
                    },
                },
            },
            orderBy: { createdAt: 'desc' },
        });

        return res.status(200).json({ success: true, businesses, contactsHidden: owner.contactsHidden });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/marketplace-businesses/:bizId', requireEffectiveAdminRole(), async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const owner = businessAdminCtrl.ownerView(req);
        const business = await prisma.businessProfile.findUnique({
            where: { id: req.params.bizId },
            include: {
                user: { select: { ...owner.select, role: true } },
                locations: true,
                products: { take: 10, orderBy: { createdAt: 'desc' } },
                penaltyPolicy: true,
                _count: {
                    select: {
                        followers: true,
                        adPosts: true,
                        dineInTabs: true,
                        reservations: true,
                        transitTrips: true,
                        showcase: true,
                        reviews: true,
                    },
                },
            },
        });

        if (!business) return res.status(404).json({ success: false, message: 'Business not found.' });

        // May this admin work in it as its owner would (one of Azaman's own
        // testing businesses), or only look? The one rule answers; the
        // business portal shows what it says.
        const acting = business.isTesting === true
            && (await authorizeAdminImpersonation(prisma, req.user, 'POST', { isTestingBusiness: true })).ok;

        return res.status(200).json({ success: true, business, contactsHidden: owner.contactsHidden, access: { canChange: acting } });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});



// ─── ADMIN 2FA (Phase 3) ─────────────────────────────────────────────────────
const speakeasy = require('speakeasy');
const qrcode = require('qrcode');
const { firstBackupCodes } = require('../controllers/backupCodesController');

// POST /api/admin/2fa/setup — generate TOTP secret + QR code
router.post('/2fa/setup', async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const userId = req.user.id;

        // Never replace the secret of an enabled authenticator: a stolen
        // session could install its own and then pass every second-factor
        // check (require2FA reads isTwoFactorEnabled + twoFactorSecret).
        // Disable first, with a valid code (/2fa/disable).
        const current = await prisma.user.findUnique({ where: { id: userId }, select: { isTwoFactorEnabled: true } });
        if (current && current.isTwoFactorEnabled) {
            return res.status(409).json({ success: false, code: '2FA_ALREADY_ENABLED', message: '2FA is already enabled. Disable it with a current code first.' });
        }

        // Generate new secret
        const secret = speakeasy.generateSecret({
            name: `AZAMAN Admin (${req.user.email || userId})`,
            length: 32,
        });

        // Generate QR code data URL
        const qrDataUrl = await qrcode.toDataURL(secret.otpauth_url);

        // Temporarily store in user record (not verified yet)
        await prisma.user.update({
            where: { id: userId },
            data: { twoFactorSecret: secret.base32 },
        });

        res.json({
            success: true,
            secret: secret.base32,
            qrCode: qrDataUrl,
            otpauthUrl: secret.otpauth_url,
        });
    } catch (err) {
        logger.error('[AdminRoutes] 2FA setup error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /api/admin/2fa/verify — verify TOTP token and enable 2FA
router.post('/2fa/verify', async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const userId = req.user.id;
        const { token } = req.body;

        if (!token) {
            return res.status(400).json({ success: false, message: 'Token is required.' });
        }

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { twoFactorSecret: true, isTwoFactorEnabled: true },
        });

        if (!user?.twoFactorSecret) {
            return res.status(400).json({ success: false, message: '2FA not set up. Call /2fa/setup first.' });
        }

        if (user.isTwoFactorEnabled) {
            return res.status(400).json({ success: false, message: '2FA is already enabled.' });
        }

        const verdict = await verifyAndClaimTotp({
            prisma,
            userId,
            secret: user.twoFactorSecret,
            token,
        });

        if (!verdict.ok) {
            return sendTotpFailure(res, verdict, { invalidStatus: 400, invalidMessage: 'Invalid token. Please try again.' });
        }

        await prisma.user.update({
            where: { id: userId },
            data: { isTwoFactorEnabled: true },
        });

        res.json({
            success: true,
            message: '2FA enabled successfully.',
            ...(await firstBackupCodes(prisma, { userId, secret: user.twoFactorSecret, wanted: req.body.withBackupCodes === true })),
        });
    } catch (err) {
        if (err && err.code === TOTP_CODES.UNAVAILABLE) return sendTotpUnavailable(res);
        logger.error('[AdminRoutes] 2FA verify error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /api/admin/2fa/disable — disable 2FA (requires current token)
router.post('/2fa/disable', async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const userId = req.user.id;
        const { token } = req.body;

        if (!token) {
            return res.status(400).json({ success: false, message: 'Token is required to disable 2FA.' });
        }

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { twoFactorSecret: true, isTwoFactorEnabled: true },
        });

        if (!user?.isTwoFactorEnabled) {
            return res.status(400).json({ success: false, message: '2FA is not enabled.' });
        }

        const verdict = await verifyAndClaimTotp({
            prisma,
            userId,
            secret: user.twoFactorSecret,
            token,
        });

        if (!verdict.ok) {
            return sendTotpFailure(res, verdict, { invalidStatus: 400, invalidMessage: 'Invalid token.' });
        }

        await prisma.user.update({
            where: { id: userId },
            data: { isTwoFactorEnabled: false, twoFactorSecret: null },
        });

        res.json({ success: true, message: '2FA disabled.' });
    } catch (err) {
        if (err && err.code === TOTP_CODES.UNAVAILABLE) return sendTotpUnavailable(res);
        logger.error('[AdminRoutes] 2FA disable error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// GET /api/admin/2fa/status — check 2FA status
router.get('/2fa/status', async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const user = await prisma.user.findUnique({
            where: { id: req.user.id },
            select: { isTwoFactorEnabled: true, twoFactorSecret: true },
        });

        res.json({
            success: true,
            enabled: user?.isTwoFactorEnabled || false,
            hasSecret: !!user?.twoFactorSecret,
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

module.exports = router;

// ── Payment Provider Health (Phase 2: Failover) ─────────────────────────────
router.get('/payment-providers/health', requireEffectivePermission('system.view', 'reports.view'), async (req, res) => {
    try {
        const failoverService = req.app.get('paymentFailoverService');
        if (!failoverService) {
            return res.json({ success: true, data: { message: 'Failover service not initialized (using single provider)' } });
        }
        const health = await failoverService.getHealthStatus();
        res.json({ success: true, data: health });
    } catch (err) {
        logger.error({ err }, '[admin] Payment provider health check failed');
        res.status(500).json({ success: false, message: 'Failed to get provider health' });
    }
});
