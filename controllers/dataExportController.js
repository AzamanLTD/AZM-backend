// controllers/dataExportController.js
// =============================================================================
// AZAMAN — GDPR Data Export (Enterprise Readiness)
//
// GET /api/security/data-export
// Returns a comprehensive JSON export of the user's personal data across all
// AZM tables, fulfilling GDPR data-portability requirements.
//
// This is the answer installed apps read: a summary, at most `limit` rows of
// each list, without messages, orders or bookings.
//
// GET /api/security/data-export/file
// The whole of it, as a file (services/dataExport). New screens use this one.
// =============================================================================

const logger = require('../src/config/logger');
const { ownTrade } = require('../services/dataExport/dataPlan');
const { readAccount, writeDataFile } = require('../services/dataExport/dataFile');
const { supportDataOf } = require('../services/support/dataExport');

// A payer's phone number may be somebody else's, and the raw notes of a payment
// can name them.
function ownTransaction(row) {
    const { payerMsisdn, initiatedByUserId, metadata, ...rest } = row;
    return rest;
}

/**
 * GET /api/security/data-export
 * Export all personal data for the authenticated user.
 */
exports.exportUserData = async (req, res) => {
    const prisma = req.app.get('prisma');
    const userId = req.user.id;
    const limit = Math.min(parseInt(req.query.limit) || 100, 500);

    try {
        // ── Core profile ──────────────────────────────────────────────
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                username: true,
                email: true,
                role: true,
                legalName: true,
                idType: true,
                profilePictureUrl: true,
                phoneNumber: true,
                phoneVerified: true,
                kycStatus: true,
                googleId: true,
                appleId: true,
                influencerCode: true,
                referredByCode: true,
                tatumPolygonAddress: true, // legacy mirror (§P.1)
                walletAddresses: {
                    select: {
                        network: true,
                        asset: true,
                        contractAddress: true,
                        address: true,
                        derivationIndex: true,
                        status: true,
                        subscriptionId: true,
                        createdAt: true,
                    },
                },
                moolrePaymentId: true,
                availableBalance: true,
                escrowLockedBalance: true,
                azmBalance: true,
                equippedCardSkin: true,
                isTwoFactorEnabled: true,
                isDeleted: true,
                createdAt: true,
                // Never exported: twoFactorSecret (the authenticator seed),
                // pinHash and idNumber (stored encrypted). Anyone holding a
                // stolen access token could take the seed and pass 2FA for
                // good; none of them is data the account holder can use.
                loginStreak: true,
                lastLoginAt: true,
            },
        });

        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        // ── Parallel data collection ──────────────────────────────────
        const [
            refreshTokens,
            contacts,
            transactions,
            trades,
            deposits,
            withdrawals,
            savings,
            savedMomo,
            escrowLocks,
            feedback,
            badges,
            support,
        ] = await Promise.all([
            // Active + revoked sessions
            prisma.refreshToken.findMany({
                where: { userId },
                // Never the id: a refresh token's id IS the token (authTokenService
                // looks sessions up by it), so exporting it handed out live sessions.
                select: { userAgent: true, ipAddress: true, createdAt: true, expiresAt: true, revokedAt: true },
                orderBy: { createdAt: 'desc' },
                take: limit,
            }),

            // Contacts (saved numbers)
            prisma.contact.findMany({
                where: { userId },
                select: { id: true, savedUserId: true, nickname: true, createdAt: true },
                take: limit,
            }),

            // Transaction history
            prisma.transactionHistory.findMany({
                where: { userId },
                orderBy: { createdAt: 'desc' },
                take: limit,
            }),

            // P2P trades
            prisma.trade.findMany({
                where: { OR: [{ userId }, { vendorId: userId }] },
                orderBy: { createdAt: 'desc' },
                take: limit,
            }),

            // Savings deposits
            prisma.savingsDeposit.findMany({
                where: { userId },
                orderBy: { createdAt: 'desc' },
                take: limit,
            }),

            // Withdrawals
            prisma.withdrawal.findMany({
                where: { userId },
                orderBy: { createdAt: 'desc' },
                take: limit,
            }),

            // Savings goals
            prisma.savingsGoal.findMany({
                where: { userId },
                include: { deposits: { orderBy: { createdAt: 'desc' }, take: 20 } },
            }),

            // Saved MoMo accounts
            prisma.savedMomoAccount.findMany({
                where: { userId },
                select: { id: true, nickname: true, provider: true, phoneNumber: true, isPrimary: true, createdAt: true },
            }),

            // Smart escrows (as payer or payee)
            prisma.smartEscrow.findMany({
                where: { OR: [{ payerId: userId }, { payeeId: userId }] },
                orderBy: { createdAt: 'desc' },
                take: limit,
            }),

            // Employee feedback given
            prisma.employeeFeedback.findMany({
                where: { givenByUserId: userId },
                select: { id: true, rating: true, comment: true, createdAt: true },
                take: limit,
            }),

            // Vendor achievements earned
            prisma.vendorAchievement.findMany({
                where: { userId },
                select: { id: true, name: true, description: true, tier: true, xpAwarded: true, unlockedAt: true },
            }),

            // What they wrote to Azaman and the answers
            supportDataOf(prisma, userId, limit),

            // Account-level snapshot (no separate dailyLogin table; streak is on User)
            // Return null if the model doesn't exist — avoids 500 on fresh DBs.
            null,
        ]);

        const exportData = {
            exportedAt: new Date().toISOString(),
            userId,
            user,
            sessions: refreshTokens,
            contacts,
            transactions: transactions.map(ownTransaction),
            trades: trades.map((t) => ownTrade(t, userId)),
            deposits,
            withdrawals,
            savingsAccounts: savings,
            savedPaymentMethods: savedMomo,
            escrowLocks,
            feedbackGiven: feedback,
            badges,
            support,
            loginStreak: user.loginStreak,
            lastLoginAt: user.lastLoginAt,
            summary: {
                totalTransactions: transactions.length,
                totalTrades: trades.length,
                totalDeposits: deposits.length,
                totalWithdrawals: withdrawals.length,
                savingsGoals: savings.length,
                savedPaymentMethods: savedMomo.length,
                activeSessions: refreshTokens.filter(t => !t.revokedAt).length,
            },
        };

        logger.info({ userId, tablesExported: Object.keys(exportData).length - 3 }, '[data-export] export generated');

        return res.json({
            success: true,
            message: 'Data export generated.',
            data: exportData,
        });
    } catch (e) {
        logger.error({ err: e }, '[data-export] error');
        return res.status(500).json({
            success: false,
            message: 'Could not generate data export.',
        });
    }
};

// One file at a time for each person on this server: a second one started
// while the first is being read would double the work for nothing.
const writing = new Set();

/**
 * GET /api/security/data-export/file
 * The whole file, sent as it is read. A failure before the first byte answers
 * with an error; after it, the connection is broken, so that the download
 * fails instead of leaving a short file that looks whole.
 */
exports.downloadUserData = async (req, res) => {
    const prisma = req.app.get('prisma');
    const userId = req.user.id;

    if (writing.has(userId)) {
        return res.status(429).json({
            success: false,
            code: 'EXPORT_RUNNING',
            message: 'Your file is already being prepared. Wait for it to finish.',
        });
    }
    writing.add(userId);

    try {
        const account = await readAccount(prisma, userId);
        if (!account) return res.status(404).json({ success: false, message: 'User not found.' });

        const now = new Date();
        res.set({
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="azaman-data-${now.toISOString().slice(0, 10)}.json"`,
            'Cache-Control': 'private, no-store',
        });
        await writeDataFile(prisma, userId, account, now, (text) => send(res, text));
        res.end();
        logger.info({ userId }, '[data-export] file sent');
        await tellOwner(prisma, req.app, userId);
    } catch (e) {
        if (e instanceof ReaderGone) return undefined;
        logger.error({ err: e, userId }, '[data-export] file error');
        if (res.headersSent) return res.destroy();
        res.removeHeader('Content-Disposition');
        return res.status(500).json({ success: false, message: 'Your file could not be prepared. Try again.' });
    } finally {
        writing.delete(userId);
    }
    return undefined;
};

class ReaderGone extends Error {}

// Waits for a slow reader instead of piling the file up in memory.
function send(res, text) {
    if (res.destroyed) return Promise.reject(new ReaderGone());
    if (res.write(text)) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const done = (settle) => () => {
            res.off('drain', drained);
            res.off('close', closed);
            settle();
        };
        const drained = done(resolve);
        const closed = done(() => reject(new ReaderGone()));
        res.on('drain', drained);
        res.on('close', closed);
    });
}

// The file holds everything, so its owner is told when one was taken.
async function tellOwner(prisma, app, userId) {
    try {
        const NotificationService = require('../services/notificationService');
        await new NotificationService(prisma, app.get('socketio')).sendNotification({
            userId,
            title: 'Your data was downloaded',
            body: 'A file with your account data was downloaded. If this was not you, sign out your other devices and change your password.',
            category: 'SECURITY_ACCOUNT',
            actionPayload: {},
        });
    } catch (err) {
        logger.warn({ err: err?.message, userId }, '[data-export] notice could not be sent');
    }
}
