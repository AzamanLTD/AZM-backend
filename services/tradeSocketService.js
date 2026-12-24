const logger = require('../src/config/logger');
const { teamBadgeOf } = require('./teamBadgeService');
// Trade timer events (time_extended, milestone_warning) carry no message
// content, so they go to the room every verified admin joins, not to
// admin_spy_room, which holds the message copies.
const ADMIN_OPS_ROOM = 'admin_ops_room';

class TradeSocketService {
    constructor(io, prisma) {
        this.io = io;
        this.prisma = prisma;
    }

    emitToTradeAndSpy(tradeId, eventName, payload) {
        const tradeRoom = `trade_${tradeId}`;
        this.io.to(tradeRoom).emit(eventName, payload);
        this.io.to(ADMIN_OPS_ROOM).emit(eventName, { tradeId, ...payload });
    }

    proxyTradeEventToSpy(tradeId, eventName, payload) {
        this.io.to(ADMIN_OPS_ROOM).emit(eventName, { tradeId, ...payload });
    }

    registerHandlers(socket) {
        // join_admin_spy is answered only by src/sockets/connectionHandler.js,
        // which checks the verified role. A second listener here joined anyone
        // who named an admin id in the payload (Socket.IO runs every listener).

        socket.on('extend_time', async (data) => {
            try {
                const tradeId = parseInt((data.tradeId || '').toString().replace(/^#/, ''));
                const addedMinutes = parseInt(data.addedMinutes, 10);

                if (isNaN(tradeId) || isNaN(addedMinutes) || addedMinutes <= 0) {
                    socket.emit('extend_time_error', { reason: 'invalid_payload' });
                    return;
                }
                // The same rules as POST /api/trades/extend: at most 120
                // minutes at a time, only while the trade is awaiting or has
                // received payment, and only the vendor extends; the buyer's
                // ask becomes a request card the vendor approves. This path
                // used to extend any trade by any amount for either party.
                if (addedMinutes > 120) {
                    socket.emit('extend_time_error', { reason: 'too_long', message: 'Maximum 120 minutes per request.' });
                    return;
                }

                const trade = await this.prisma.trade.findUnique({
                    where: { id: tradeId },
                    select: { expiresAt: true, status: true, userId: true, vendorId: true, user: { select: { username: true } } }
                });

                if (!trade) {
                    socket.emit('extend_time_error', { reason: 'trade_not_found' });
                    return;
                }
                // Only the trade's buyer or vendor may move its deadline.
                const me = socket.user && socket.user.id;
                if (me == null || (trade.userId !== me && trade.vendorId !== me)) {
                    socket.emit('extend_time_error', { reason: 'not_participant' });
                    return;
                }
                if (trade.status !== 'PENDING_PAYMENT' && trade.status !== 'PAID') {
                    socket.emit('extend_time_error', { reason: 'invalid_status', status: trade.status });
                    return;
                }
                if (trade.vendorId !== me) {
                    await this._requestExtension(socket, tradeId, trade, addedMinutes);
                    return;
                }

                const currentExpires = new Date(trade.expiresAt);
                const newExpires = new Date(currentExpires.getTime() + addedMinutes * 60 * 1000);

                await this.prisma.trade.update({
                    where: { id: tradeId },
                    data: { expiresAt: newExpires }
                });

                const NotificationService = require('./notificationService');
                const notifSvc = new NotificationService(this.prisma, this.io);

                const payload = {
                    tradeId,
                    addedMinutes,
                    newExpiresAt: newExpires,
                    message: `Trade timer extended by ${addedMinutes} minutes.`
                };

                this.emitToTradeAndSpy(tradeId, 'time_extended', payload);

                // Phase N2: route through notificationService for DB + socket + FCM
                await Promise.all([
                    notifSvc.sendNotification({
                        userId: trade.userId,
                        title: 'Timer Extended',
                        body: `Trade #${tradeId} has been extended by ${addedMinutes} minutes.`,
                        category: 'GENERAL',
                        actionPayload: { action: 'OPEN_TRADE', tradeId: String(tradeId) }
                    }),
                    notifSvc.sendNotification({
                        userId: trade.vendorId,
                        title: 'Timer Extended',
                        body: `Trade #${tradeId} has been extended by ${addedMinutes} minutes.`,
                        category: 'GENERAL',
                        actionPayload: { action: 'OPEN_TRADE', tradeId: String(tradeId) }
                    })
                ]);

                logger.info(`⏱️ Trade #${tradeId} extended by ${addedMinutes}min → ${newExpires.toISOString()}`);
            } catch (err) {
                logger.error({ err: err }, 'extend_time error');
                socket.emit('extend_time_error', { reason: 'server_error', detail: err.message });
            }
        });

        // Client-sent chat_message / time_extended / milestone_warning /
        // trade_update / payment_confirmed / new_message used to be copied
        // into the admin room for any trade id the client named, letting any
        // user put events in front of admins. Nothing reads those copies:
        // the server sends the real events to the trade room and the admin
        // room itself (emitToTradeAndSpy). They are no longer forwarded.
    }

    // The buyer's extension ask, as POST /api/trades/extend with isRequest:
    // a TIME_EXTENSION_REQUEST card in the trade chat for the vendor to
    // grant (POST /api/trades/extend/respond). The deadline does not move.
    async _requestExtension(socket, tradeId, trade, addedMinutes) {
        const conversation = await this.prisma.conversation.findUnique({ where: { tradeId: String(tradeId) } });
        if (!conversation) {
            socket.emit('extend_time_error', { reason: 'conversation_not_found' });
            return;
        }
        const msg = await this.prisma.message.create({
            data: {
                conversationId: conversation.id,
                senderId: trade.userId,
                tradeId,
                messageType: 'TEXT',
                content: JSON.stringify({ type: 'TIME_EXTENSION_REQUEST', addedMinutes, status: 'PENDING', requestedBy: trade.userId }),
            },
        });
        this.io.to(`trade_${tradeId}`).emit('new_message', {
            id: msg.id,
            content: msg.content,
            messageType: msg.messageType,
            createdAt: msg.createdAt,
            sender: {
                id: trade.userId,
                username: trade.user && trade.user.username,
                teamBadge: await teamBadgeOf(this.prisma, trade.userId),
            },
        });
        const NotificationService = require('./notificationService');
        await new NotificationService(this.prisma, this.io).sendNotification({
            userId: trade.vendorId,
            title: 'Time Extension Requested',
            body: `${(trade.user && trade.user.username) || 'The buyer'} requested ${addedMinutes} more minutes. Tap to respond.`,
            category: 'VENDOR_PRIORITY',
            actionPayload: { route: `/trade/${tradeId}`, action: 'OPEN_TRADE', tradeId: String(tradeId) },
        });
        socket.emit('extend_time_requested', { tradeId, addedMinutes, messageId: msg.id });
    }

    emitMilestoneWarning(tradeId, milestonePercent) {
        const payload = {
            tradeId,
            milestone: `${milestonePercent}%`,
            message: 'Time is running out! Please update the vendor or request an extension.',
            timestamp: new Date().toISOString()
        };
        this.emitToTradeAndSpy(tradeId, 'milestone_warning', payload);
        return payload;
    }
}

module.exports = TradeSocketService;
