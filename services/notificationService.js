// services/notificationService.js
// =============================================================================
// AZAMAN V2 — NOTIFICATION SERVICE  (Phase 2.4 Upgrade)
//
// Every notification passes through one pipeline:
//   1. DB  → prisma.notification.create  (60-second batch dedup for OPEN_TRADE)
//   2. WS  → io.to(`user_${userId}`).emit('new_notification', …)
//   3. FCM → when the user is offline and wants it (services/notificationChoices.js)
//
// actionPayload is ALWAYS a Flutter deep-link object:
//   { route: '/path', action: 'ACTION_NAME', …extra }
//
// Valid NotificationCategory values (matches Prisma enum):
//   GENERAL | SECURITY_ACCOUNT | VENDOR_PRIORITY | ADMIN_SYSTEM
// =============================================================================

const logger = require('../src/config/logger');
const { pushToUser } = require('./notificationChoices');
const { pushIsUnwanted } = require('./userBlockService');

const NOTIFICATION_CATEGORIES = Object.freeze([
    'GENERAL', 'SECURITY_ACCOUNT', 'VENDOR_PRIORITY', 'ADMIN_SYSTEM', 'MONEY', 'SOCIAL',
    'CHAT', 'SYSTEM', 'VAULT', 'SUSU', 'SMART_ROUTE', 'AUCTION', 'STOREFRONT',
]);

// MARKETPLACE: marketplace bookings, reviews and storefront events are STOREFRONT.
// MARKET: USDC/GHS rate events are MONEY. TRADE: P2P trade events are MONEY.
const LEGACY_CATEGORY_ALIASES = Object.freeze({
    MARKETPLACE: 'STOREFRONT',
    MARKET: 'MONEY',
    TRADE: 'MONEY',
});

class NotificationService {
    constructor(prisma, io) {
        this.prisma           = prisma;
        this.io               = io;
        this.BATCH_WINDOW_MS  = 60 * 1000; // 1 minute dedup window
    }

    // =========================================================================
    // PRIMARY ENTRY POINT
    // =========================================================================

    /**
     * sendNotification
     *
     * Creates a DB record, emits a socket event, and fires FCM if the user
     * has no active socket connection and has not turned that kind off.  The
     * record and the event happen for every call.
     *
     * @param {{ userId, title, body, category, actionPayload, actorId? }} params
     *   actionPayload MUST be a plain object with at minimum { route: string }
     *   actorId: the person whose own action this is about. When the receiver
     *   has blocked them the in-app record is written as usual and no push is
     *   sent (services/userBlockService.js).
     */
    async sendNotification({ userId, title, body, category, actionPayload, actorId = null }) {
        const parsedUserId = parseInt(userId, 10);
        if (isNaN(parsedUserId)) throw new Error('Invalid userId');

        const normalizedCategory = this._normalizeCategory(category);

        // ── 60-second dedup for repeated OPEN_TRADE events ─────────────────
        const batchKey = this._buildBatchKey(actionPayload);
        if (batchKey) {
            const batched = await this._tryBatchUpdate(parsedUserId, batchKey, body, normalizedCategory);
            if (batched) return batched;
        }

        // ── Persist ────────────────────────────────────────────────────────
        const record = await this.prisma.notification.create({
            data: {
                userId:        parsedUserId,
                title,
                body,
                category:      normalizedCategory,
                actionPayload: this._ensureDeepLink(actionPayload)
            }
        });

        // ── Real-time socket emit ──────────────────────────────────────────
        this._emitSocketEvent(parsedUserId, record);

        // ── Offline FCM push ───────────────────────────────────────────────
        if (!(await pushIsUnwanted(this.prisma, parsedUserId, actorId))) {
            await this._triggerPushNotification(parsedUserId, title, body, actionPayload, normalizedCategory);
        }

        return record;
    }

    /**
     * Tells the member about a notification that is already stored: live when
     * the app is open, by push when it is not. For callers that must write the
     * row inside their own transaction and speak only after it commits.
     * `pushBody` is a shorter text for the push, when the stored one is long.
     */
    async announce({ pushBody = null, ...record }) {
        this._emitSocketEvent(record.userId, record);
        await this._triggerPushNotification(record.userId, record.title, pushBody || record.body, record.actionPayload, record.category);
    }

    // =========================================================================
    // BATCH DEDUPLICATION  (prevents notification spam for rapid-fire events)
    // =========================================================================

    async _tryBatchUpdate(userId, batchKey, newBody, category) {
        const cutoff = new Date(Date.now() - this.BATCH_WINDOW_MS);
        const where = {
            userId,
            category,
            createdAt: { gte: cutoff },
        };

        if (batchKey.filters?.length) {
            where.AND = batchKey.filters;
        } else if (batchKey.path && batchKey.value !== undefined) {
            where.actionPayload = { path: batchKey.path, equals: batchKey.value };
        }

        const existing = await this.prisma.notification.findFirst({
            where,
            orderBy: { createdAt: 'desc' }
        });

        if (!existing) return null;

        const updated = await this.prisma.notification.update({
            where: { id: existing.id },
            data:  { body: newBody, updatedAt: new Date() }
        });

        this._emitSocketEvent(userId, updated);
        return updated;
    }

    _buildBatchKey(actionPayload) {
        if (!actionPayload) return null;
        if (actionPayload.action === 'OPEN_TRADE' && actionPayload.tradeId) {
            return {
                filters: [
                    { actionPayload: { path: ['action'], equals: 'OPEN_TRADE' } },
                    { actionPayload: { path: ['tradeId'], equals: String(actionPayload.tradeId) } },
                ],
            };
        }
        if (actionPayload.action === 'OPEN_WALLET' && actionPayload.reference) {
            return { path: ['reference'], value: actionPayload.reference };
        }
        return null;
    }

    // =========================================================================
    // SOCKET + FCM
    // =========================================================================

    _emitSocketEvent(userId, record) {
        if (!this.io) return;
        this.io.to(`user_${userId}`).emit('new_notification', {
            id:            record.id,
            title:         record.title,
            body:          record.body,
            category:      record.category,
            actionPayload: record.actionPayload,
            isRead:        record.isRead,
            createdAt:     record.createdAt
        });
    }

    async _triggerPushNotification(userId, title, body, actionPayload, category = null) {
        try {
            // Only fire FCM when the user has no live socket connection
            if (this.io && typeof this.io.in === 'function') {
                try {
                    const sockets = await this.io.in(`user_${userId}`).allSockets();
                    if (sockets && sockets.size > 0) return; // user is online — skip FCM
                } catch (_) {
                    // socket adapter not available (e.g. test environment) — proceed to FCM
                }
            }

            // Convert actionPayload to flat string map for FCM data
            const data = {};
            if (actionPayload) {
                Object.keys(actionPayload).forEach(key => {
                    data[key] = String(actionPayload[key]);
                });
            }

            await pushToUser(this.prisma, userId, { title, body, data, category });
        } catch (err) {
            logger.error({ err: err }, '[NotificationService] FCM error');
        }
    }

    // =========================================================================
    // DEEP-LINK PAYLOAD HELPERS
    // Enforce { route, action, ...extras } shape required by Flutter Navigator
    // =========================================================================

    /**
     * Ensure every actionPayload has a `route` key for Flutter deep-linking.
     * If the caller already included `route`, this is a no-op.
     */
    _ensureDeepLink(payload) {
        if (!payload) return { route: '/', action: 'OPEN_HOME' };
        if (!payload.route) {
            // Derive route from action if possible
            const routeMap = {
                OPEN_TRADE:     `/trade/${payload.tradeId || ''}`,
                OPEN_WALLET:    '/wallet',
                OPEN_WAR_ROOM:  '/admin/war-room',
                OPEN_DISPUTE:   `/dispute/${payload.disputeId || ''}`,
                OPEN_QUEUE:     '/queue',
                VIEW_BADGE:     '/badges',
                VIEW_CFO_REPORT:'/admin/cfo',
                APPROVE_DISCOUNT:'/admin/discounts',
                OPEN_HOME:      '/'
            };
            return { ...payload, route: routeMap[payload.action] || '/' };
        }
        return payload;
    }

    // =========================================================================
    // PRE-BUILT PAYLOADS — Flutter-ready deep-link format
    // =========================================================================

    formatTradeStarted(tradeId) {
        return {
            title:         'Trade Started',
            body:          `Trade #${tradeId} has been opened.`,
            category:      'MONEY',
            actionPayload: {
                route:   `/trade/${tradeId}`,
                action:  'OPEN_TRADE',
                tradeId: String(tradeId)
            }
        };
    }

    formatTradeCompleted(tradeId) {
        return {
            title:         '🎉 Trade Complete',
            body:          `Trade #${tradeId} has been completed successfully.`,
            category:      'MONEY',
            actionPayload: {
                route:   `/trade/${tradeId}`,
                action:  'OPEN_TRADE',
                tradeId: String(tradeId)
            }
        };
    }

    formatDisputeUpdated(disputeId) {
        return {
            title:         'Dispute Updated',
            body:          `Dispute #${disputeId} has new activity.`,
            category:      'SECURITY_ACCOUNT',
            actionPayload: {
                route:     `/dispute/${disputeId}`,
                action:    'OPEN_DISPUTE',
                disputeId: String(disputeId)
            }
        };
    }

    formatDepositSuccess(amountUsdc, reference = null) {
        return {
            title:         '💰 Deposit Confirmed',
            body:          amountUsdc
                ? `GH₵${amountUsdc} USDC added to your wallet.`
                : 'Your deposit has been confirmed.',
            category:      'MONEY',
            actionPayload: {
                route:     '/wallet',
                action:    'OPEN_WALLET',
                reference: reference,
            }
        };
    }

    formatPaymentTransfer(fromUsername, amountUsdc, conversationId) {
        return {
            title:         `💸 ${fromUsername} sent you ${amountUsdc} USDC`,
            body:          `${amountUsdc} USDC has been transferred to your account.`,
            category:      'MONEY',
            actionPayload: {
                route:          `/chat/${conversationId}`,
                action:         'OPEN_CHAT',
                conversationId: String(conversationId)
            }
        };
    }

    formatQueuePosition(adId, queuePosition) {
        return {
            title:         '⏳ You Are In The Queue',
            body:          `You are #${queuePosition} in the queue. We'll notify you when a slot opens.`,
            category:      'GENERAL',
            actionPayload: {
                route:         '/queue',
                action:        'OPEN_QUEUE',
                adId:          String(adId),
                queuePosition: String(queuePosition)
            }
        };
    }

    formatAiMaticLowWarning(maticBalance, threshold) {
        return {
            title:         '⚠️ System MATIC Balance Low',
            body:          `SystemHotWallet MATIC balance (${maticBalance}) is below the safe threshold (${threshold}). Top-up required.`,
            category:      'ADMIN_SYSTEM',
            actionPayload: {
                route:        '/admin/war-room',
                action:       'OPEN_WAR_ROOM',
                maticBalance: String(maticBalance),
                threshold:    String(threshold)
            }
        };
    }

    formatLeaderboardTopUser(rank, totalVolume) {
        return {
            title:       `🏆 You're #${rank} on the Leaderboard!`,
            body:        `You traded ${totalVolume.toFixed(2)} USDC this week. A discount credit is on its way.`,
            category:    'SOCIAL',
            actionPayload: {
                route:       '/leaderboard',
                action:      'VIEW_LEADERBOARD',
                rank:        String(rank),
                totalVolume: String(totalVolume)
            }
        };
    }

    formatAdminDiscountApprovalRequest(userId, rank, totalVolume) {
        return {
            title:    `Discount Approval — Rank #${rank} User`,
            body:     `User #${userId} is ranked #${rank} this week with ${totalVolume.toFixed(2)} USDC volume. Approve a discount credit?`,
            category: 'ADMIN_SYSTEM',
            actionPayload: {
                route:       '/admin/discounts',
                action:      'APPROVE_DISCOUNT',
                userId:      String(userId),
                rank:        String(rank),
                totalVolume: String(totalVolume)
            }
        };
    }

    // =========================================================================
    // CONVENIENCE SEND METHODS
    // =========================================================================

    async sendTradeStarted(userId, tradeId) {
        return this.sendNotification({ userId, ...this.formatTradeStarted(tradeId) });
    }

    async sendTradeCompleted(userId, tradeId) {
        return this.sendNotification({ userId, ...this.formatTradeCompleted(tradeId) });
    }

    async sendDisputeUpdated(userId, disputeId) {
        return this.sendNotification({ userId, ...this.formatDisputeUpdated(disputeId) });
    }

    async sendDepositSuccess(userId, amountUsdc) {
        return this.sendNotification({ userId, ...this.formatDepositSuccess(amountUsdc) });
    }

    async sendPaymentTransfer(receiverId, fromUsername, amountUsdc, conversationId) {
        return this.sendNotification({
            userId: receiverId,
            ...this.formatPaymentTransfer(fromUsername, amountUsdc, conversationId)
        });
    }

    async sendAiMaticLowWarning(adminUserId, maticBalance, threshold) {
        return this.sendNotification({
            userId: adminUserId,
            ...this.formatAiMaticLowWarning(maticBalance, threshold)
        });
    }

    // =========================================================================
    // READ / MANAGEMENT
    // =========================================================================

    async getNotifications(userId, opts = {}) {
        const parsedUserId = parseInt(userId, 10);
        const { page = 1, limit = 20, unreadOnly = false, cursor = null, category = null } = opts;

        const where = { userId: parsedUserId };
        // Backend E: dismissed notifications are hidden from the owner's
        // list in ALL modes (the event record itself is preserved).
        where.isDismissed = false;
        if (unreadOnly) where.isRead = false;
        if (category) where.category = String(category).toUpperCase();

        // Cursor mode: O(limit) lookup against the composite index.
        // Skip 1 ensures the cursor row itself isn't repeated on the next page.
        // Secondary `id` sort breaks ties on createdAt (notification fan-out
        // can produce same-millisecond rows) so cursor pages don't skip or
        // duplicate.
        // One row beyond the page is fetched to tell whether another page
        // follows (hasMore); it is not returned.
        if (cursor) {
            const fetched = await this.prisma.notification.findMany({
                where,
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                take: limit + 1,
                cursor: { id: String(cursor) },
                skip: 1
            });
            const notifications = fetched.slice(0, limit);
            return { notifications, page: null, limit, total: null, mode: 'cursor', hasMore: fetched.length > limit };
        }

        // Legacy offset mode. Total is only computed on page 1 to spare the
        // count query on every paginated fetch — clients that need a precise
        // total can re-request page 1.
        const skip = (page - 1) * limit;
        const findPromise = this.prisma.notification.findMany({
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            skip,
            take: limit + 1
        });
        const countPromise = page === 1
            ? this.prisma.notification.count({ where })
            : Promise.resolve(null);
        const [fetched, total] = await Promise.all([findPromise, countPromise]);
        const notifications = fetched.slice(0, limit);

        return { notifications, total, page, limit, mode: 'offset', hasMore: fetched.length > limit };
    }

    async markAsRead(notificationId, userId) {
        const parsedUserId = parseInt(userId, 10);
        const notification = await this.prisma.notification.findUnique({
            where: { id: notificationId }
        });
        if (!notification) throw new Error('Notification not found');
        if (notification.userId !== parsedUserId) throw new Error('Not authorized');

        return this.prisma.notification.update({
            where: { id: notificationId },
            data:  { isRead: true }
        });
    }

    async markAllAsRead(userId) {
        return this.prisma.notification.updateMany({
            where: { userId: parseInt(userId, 10), isRead: false },
            data:  { isRead: true }
        });
    }

    async getUnreadCount(userId) {
        return this.prisma.notification.count({
            where: { userId: parseInt(userId, 10), isRead: false, isDismissed: false }
        });
    }

    // =========================================================================
    // BACKEND E — OWNER-SCOPED SOFT DISMISSAL
    // =========================================================================
    // Hides a notification from the owner's list and unread count WITHOUT
    // deleting it: financial/security/dispute event records and their
    // audit trails keep their Notification rows. Idempotent by the flag;
    // converges safely with concurrent markAsRead (independent columns).
    async dismissNotification(notificationId, userId) {
        const parsedUserId = parseInt(userId, 10);
        const owned = { id: String(notificationId), userId: parsedUserId };
        // Owner-scoped mutation: every statement is keyed by BOTH id and
        // owner. A notification that belongs to another user is
        // indistinguishable from one that does not exist — same honest 404,
        // no existence disclosure through a 403.
        //
        // Write-once audit field: the first dismissal stamps dismissedAt in a
        // single conditional UPDATE (dismissedAt IS NULL), so two concurrent
        // dismissals cannot both stamp it; a repeat dismissal changes nothing.
        // Read state is never touched by dismissal.
        await this.prisma.notification.updateMany({
            where: { ...owned, dismissedAt: null },
            data: { isDismissed: true, dismissedAt: new Date() }
        });
        const row = await this.prisma.notification.findFirst({ where: owned });
        if (!row) throw new Error('Notification not found');
        if (!row.isDismissed) {
            // A stamped row whose flag was cleared by hand: re-assert the flag
            // and keep the original stamp.
            return this.prisma.notification.update({ where: { id: row.id }, data: { isDismissed: true } });
        }
        return row;
    }

    // =========================================================================
    // INTERNALS
    // =========================================================================

    _normalizeCategory(category) {
        // Must mirror the Prisma NotificationCategory enum exactly (the
        // payload-contract suite checks it against prisma/schema.prisma).
        // STOREFRONT was once missing here, so a real enum category was
        // silently downgraded to GENERAL at the persistence boundary.
        if (NOTIFICATION_CATEGORIES.includes(category)) return category;
        // Labels some producers used that are not enum values. Each one names
        // something the enum already has a category for, so it is filed there
        // rather than quietly becoming GENERAL.
        if (Object.prototype.hasOwnProperty.call(LEGACY_CATEGORY_ALIASES, category)) {
            return LEGACY_CATEGORY_ALIASES[category];
        }
        // Anything else is a producer bug. It still persists (a lost
        // notification is worse), but it is logged, never silent.
        logger.warn({ category }, '[NotificationService] unknown notification category stored as GENERAL');
        return 'GENERAL';
    }
}

module.exports = NotificationService;
module.exports.NOTIFICATION_CATEGORIES = NOTIFICATION_CATEGORIES;
module.exports.LEGACY_CATEGORY_ALIASES = LEGACY_CATEGORY_ALIASES;
