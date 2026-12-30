/**
 * Socket.IO Connection Handler
 *
 * Extracted from server.js as part of Phase 1 modularization.
 * Handles all real-time socket events: room management, trade execution,
 * chat, friend presence, balance updates, etc.
 *
 * @param {object} io            - Socket.IO server instance
 * @param {object} deps           - Dependency bag
 * @param {object} deps.prisma    - Prisma client
 * @param {object} deps.socketRateLimiter
 * @param {object} deps.logger
 * @param {object} deps.tradeSocketService
 * @param {object} deps.chatSocketService
 * @param {object} deps.groupChatSocketService
 * @param {object} deps.friendSocketService
 * @param {object} deps.ticketSocketService
 * @param {object} deps.notificationService
 * @param {function} deps.pushIfOffline
 * @param {function} deps.emitBalanceUpdate
 */
const logger = require('../config/logger');
const { isTillOrder } = require('../lib/tillOrder');
const { registerLiveChannelHandlers } = require('./liveChannels');
const { joinGroupRoom } = require('./groupRoom');
const privacy = require('../../services/privacyChoices');
const { adminDoorClosed } = require('../../services/signIn/door');
const { followScreen } = require('../../services/onScreen');

function setupSocketHandlers(io, deps) {
    const {
        prisma,
        socketRateLimiter,
        tradeSocketService,
        chatSocketService,
        groupChatSocketService,
        friendSocketService,
        ticketSocketService,
        notificationService,
        webrtcSocketService,
        pushIfOffline,
        emitBalanceUpdate,
    } = deps;

    io.on('connection', (socket) => {
        const userId = socket.user.id;

        // Attach BEFORE any event handlers below run so it guards every one.
        socketRateLimiter.attach(socket);

        // Whether this is an app that is in front of the person (phone alerts).
        followScreen(socket);

        // Auto-join user's own rooms (safe — verified by JWT)
        socket.join(`user_${userId}`);
        socket.join(`balance_room_${userId}`);

        // Emit current balance immediately on connection
        emitBalanceUpdate(userId).catch(err => {
            logger.error({ err }, 'Socket connect: initial balance emit error');
        });

        // ── B-7: Online / Offline / Last-Seen tracking ────────────────────────
        prisma.user.update({
            where: { id: userId },
            data: { isOnline: true, lastSeenAt: new Date() },
        }).catch(() => {});

        // Only the people who may see it (services/privacyChoices.js).
        const announcedOnline = privacy.announcePresence(prisma, socket.broadcast, userId, 'user_online',
            { userId, lastSeenAt: new Date().toISOString() });

        socket.on('user_heartbeat', () => {
            prisma.user.update({
                where: { id: userId },
                data: { lastSeenAt: new Date() },
            }).catch(() => {});
        });

        // 1. Room Management — VALIDATED against socket.user
        socket.on('join_balance_room', (requestedUserId) => {
            if (parseInt(requestedUserId) === userId) {
                socket.join(`balance_room_${userId}`);
            }
        });

        socket.on('join_user_room', (data) => {
            let requestedId;
            if (typeof data === 'object' && data !== null) {
                requestedId = data.userId || data.id;
            } else {
                requestedId = data;
            }
            if (parseInt(requestedId) === userId) {
                socket.join(`user_${userId}`);
            }
        });

        // Only legacy clients pass a bare group id. GroupChatSocketService
        // handles the object payload without a second membership query here.
        socket.on('join_group', async (groupId) => {
            if (typeof groupId !== 'string' || !groupId) return;
            try {
                await joinGroupRoom(socket, groupId, async () => {
                    const member = await prisma.groupMember.findUnique({
                        where: { groupId_userId: { groupId, userId } },
                    });
                    return Boolean(member && !member.removedAt);
                });
            } catch (_) { /* swallow */ }
        });
        socket.on('leave_group', (groupId) => {
            if (typeof groupId === 'string' && groupId) socket.leave(`group_${groupId}`);
        });

        socket.on('join_susu', async (susuGroupId) => {
            if (!susuGroupId) return;
            try {
                const m = await prisma.susuMember.findUnique({
                    where: { susuGroupId_userId: { susuGroupId, userId } },
                });
                if (m) socket.join(`susu_${susuGroupId}`);
            } catch (_) { /* swallow */ }
        });
        socket.on('leave_susu', (susuGroupId) => {
            if (susuGroupId) socket.leave(`susu_${susuGroupId}`);
        });

        socket.on('join_trade', async (tradeId) => {
            if (!tradeId) return;
            const cleanId = tradeId.toString().replace(/^#/, '');
            try {
                const trade = await prisma.trade.findUnique({
                    where: { id: parseInt(cleanId) },
                    select: { userId: true, vendorId: true }
                });
                if (trade && (trade.userId === userId || trade.vendorId === userId)) {
                    socket.join(`trade_${cleanId}`);
                }
            } catch (err) { /* Silently reject invalid trade IDs */ }
        });

        // Order tracking room — customer or business owner can join
        socket.on('join_order', async (data) => {
            const orderId = typeof data === 'object' ? data?.orderId : data;
            if (!orderId) return;
            try {
                const order = await prisma.businessOrder.findUnique({
                    where: { id: orderId.toString() },
                    select: { customerId: true, businessProfileId: true, orderRef: true }
                });
                if (order) {
                    // Check if user is the customer or the business owner. A
                    // till sale has no customer: an old one recorded against
                    // the cashier does not let the cashier in as its customer.
                    const bizProfile = await prisma.businessProfile.findUnique({
                        where: { id: order.businessProfileId },
                        select: { userId: true }
                    });
                    const asCustomer = order.customerId === userId && !isTillOrder(order);
                    if (asCustomer || bizProfile?.userId === userId) {
                        socket.join(`order_${orderId}`);
                    }
                }
            } catch (err) { /* Silently reject invalid order IDs */ }
        });
        socket.on('leave_order', (data) => {
            const orderId = typeof data === 'object' ? data?.orderId : data;
            if (orderId) socket.leave(`order_${orderId}`);
        });

        // Live channels: a business's kitchen, a dine-in tab, a table, a
        // transit trip. Every join is checked against the database
        // (src/sockets/liveChannels.js; events in docs/live-events.md).
        registerLiveChannelHandlers(socket, { prisma, userId });

        // --- Socket Service Handlers ---
        tradeSocketService.registerHandlers(socket);
        chatSocketService.registerHandlers(socket);
        groupChatSocketService.registerHandlers(socket);
        friendSocketService.registerHandlers(socket);
        ticketSocketService.registerHandlers(socket);

        // 2. LIVE CHAT
        socket.on('typing', (data) => {
            // Only into a trade room the sender joined (join_trade checks the
            // trade's parties).
            if (data && data.tradeId && socket.rooms && socket.rooms.has(`trade_${data.tradeId}`)) {
                socket.to(`trade_${data.tradeId}`).emit('vendor_typing', { isTyping: data.isTyping });
            }
        });

        socket.on('mark_messages_read', async (data) => {
            try {
                const rawTradeId = (data.tradeId || '').toString().replace(/^#/, '');
                const tradeId = parseInt(rawTradeId);
                if (isNaN(tradeId)) return;

                const trade = await prisma.trade.findUnique({ where: { id: tradeId } });
                if (!trade) return;
                if (trade.userId !== userId && trade.vendorId !== userId) return;
                if (!(await privacy.readMarksShown(prisma, trade.userId, trade.vendorId))) return;

                socket.to(`trade_${tradeId}`).emit('messages_read_update', {
                    readerId: userId === trade.userId ? 'buyer' : 'vendor',
                    tradeId: tradeId,
                    readAt: new Date().toISOString()
                });
            } catch (err) {
                logger.error({ err }, "mark_messages_read error");
            }
        });

        // 3. TRADE EXECUTION — CRITICAL-5: Authorization check
        socket.on('vendor_accept', async (data) => {
            try {
                const tradeId = parseInt((data.tradeId || '').toString().replace(/^#/, ''));
                if (isNaN(tradeId)) return;

                const trade = await prisma.trade.findUnique({
                    where: { id: tradeId },
                    select: { vendorId: true, userId: true, status: true }
                });

                if (!trade) {
                    socket.emit('trade_error', { message: 'Trade not found.', tradeId });
                    return;
                }
                if (trade.vendorId !== userId) {
                    socket.emit('trade_error', { message: 'Not authorized: You are not the vendor on this trade.', tradeId });
                    return;
                }
                if (trade.status !== 'PENDING' && trade.status !== 'PENDING_PAYMENT') {
                    socket.emit('trade_error', { message: `Cannot accept: trade is already ${trade.status}.`, tradeId });
                    return;
                }

                const claimed = await prisma.trade.updateMany({
                    where: { id: tradeId, status: { in: ['PENDING', 'PENDING_PAYMENT'] } },
                    data:  { status: 'PENDING_PAYMENT' }
                });
                if (claimed.count === 0) return;

                const updatedTrade = await prisma.trade.findUnique({ where: { id: tradeId } });
                io.to(`trade_${tradeId}`).emit('trade_update', {
                    status: 'PENDING_PAYMENT',
                    vendorPaymentDetails: updatedTrade.vendorPaymentDetails
                });

                await notificationService.sendNotification({
                    userId:        trade.userId,
                    title:         'Trade Accepted',
                    body:          `Vendor accepted your order #${tradeId}. Complete payment to continue.`,
                    category:      'MONEY', // a P2P trade event; 'TRADE' is not a NotificationCategory value
                    actionPayload: { action: 'OPEN_TRADE', tradeId: String(tradeId) }
                });
                pushIfOffline(
                    trade.userId,
                    'Trade Accepted',
                    `Vendor accepted your order #${tradeId}. Complete payment to continue.`,
                    { type: 'TRADE_UPDATE', tradeId: tradeId }
                );
            } catch (e) {
                logger.error({ err: e }, "vendor_accept error");
            }
        });

        // HIGH-10: Admin rooms. The admin portal sends join_admin_spy on
        // every connect. The admin's role is resolved from the database as
        // requireEffectivePermission does (never the token's role claim,
        // which says ADMIN for every specialized admin).
        //  - admin_ops_room: operational events (admin_alert for withdrawals,
        //    payouts, custody and the CFO worker, escrow_* events, vendor
        //    applications, trade timer events). Every verified admin joins.
        //  - admin_spy_room: the message mirror (copies of trade and personal
        //    chat messages). Only an admin holding messages.view joins:
        //    support admins, super admins and legacy full admins.
        // A finance, compliance or read-only admin used to be refused the one
        // admin room and so lost every live alert along with the messages.
        socket.on('join_admin_spy', async () => {
            const denied = () => socket.emit('error', { message: 'Access denied: an admin role is required.' });
            try {
                if (adminDoorClosed(socket.user)) return denied();
                const rbac = require('../../controllers/adminRbacController');
                const role = await rbac.resolveEffectiveAdminRole(prisma, userId);
                if (!role) return denied();
                socket.join('admin_ops_room');
                if (rbac.checkAdminPermission({ id: userId, role }, 'messages.view')) {
                    socket.join('admin_spy_room');
                }
            } catch (err) {
                logger.error({ err }, 'join_admin_spy: admin role resolution failed');
                denied();
            }
        });

        // ── WebRTC CALL SIGNALING ────────────────────────────────────────────
        if (webrtcSocketService) {
            webrtcSocketService.register(socket, userId);
        }

        socket.on('disconnect', () => {
            const now = new Date();
            prisma.user.update({
                where: { id: userId },
                data: { isOnline: false, lastSeenAt: now },
            }).catch(() => {});
            // After the online notice, so a short visit does not end as "online".
            announcedOnline.then(() => privacy.announcePresence(prisma, socket.broadcast, userId, 'user_offline',
                { userId, lastSeenAt: now.toISOString() }));
        });
    });
}

module.exports = { setupSocketHandlers };
