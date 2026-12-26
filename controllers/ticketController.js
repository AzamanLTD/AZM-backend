// =============================================================================
// TICKETS CONTROLLER — Phase UI-4 (2026-05-26)
//
// Handles isolated chat workspaces ("Tickets") created inside an existing
// peer-to-peer friendship to track a specific business deal, transaction, or
// agreement. Tickets are NOT escrow-backed P2P trades — they are lightweight
// social-transactional records.
//
// Endpoints (all `protect`):
//   • POST   /api/tickets                  — create
//   • GET    /api/tickets                  — list (paginated)
//   • GET    /api/tickets/:id              — detail + last 50 messages
//   • POST   /api/tickets/:id/messages     — send message in workspace
//   • PATCH  /api/tickets/:id/status       — close / cancel / reopen
//   • POST   /api/tickets/:id/presence     — emit presence ping
//
// Socket events:
//   • ticket_created        — room friendship_${id}, both parties refresh
//   • ticket_message        — room ticket_${id}, both parties' workspace updates
//   • ticket_presence_update — room friendship_${id}, banner toggle
//   • ticket_status_changed — room friendship_${id}, dashboard refresh
// =============================================================================

const VALID_TYPES = new Set(['BUY', 'SELL', 'ESCROW', 'SERVICE_SWAP']);
const VALID_STATUSES = new Set(['OPEN', 'CLOSED', 'CANCELLED']);
const VALID_MESSAGE_TYPES = new Set([
    'TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT', 'AUDIO', 'LINK', 'TRANSFER', 'SYSTEM'
]);

// Smart Escrow & Business Accounts (2026-06-14): ESCROW-type tickets auto-create
// a SmartEscrow record; business-mode tickets bypass the friendship requirement.
const logger = require('../src/config/logger');
const { cediTextFor } = require('../services/merchantCediText');
const escrowService = require('../services/escrowService');
const businessOrderService = require('../services/businessOrderService');
const bizNotificationService = require('../services/bizNotificationService');
const { findOrderRefusal, sendOrderRefusal, OrderAvailabilityError } = require('../services/menuAvailabilityService');
const userBlocks = require('../services/userBlockService');
const { addTeamBadges } = require('../services/teamBadgeService');
const { THING, checkName } = require('../services/names/nameGuard');
const { mayCarry, REFUSED } = require('../services/ourMedia');
const { previewFor } = require('../services/messagePreview');
const { LOCAL_ID_REFUSAL, readLocalId, findSent, createOnce } = require('../services/chat/sendOnce');

// ── helpers ─────────────────────────────────────────────────────────────────

async function _verifyFriendshipParticipant(prisma, friendshipId, userId) {
    const friendship = await prisma.friendship.findUnique({
        where: { id: friendshipId },
        select: {
            id: true,
            requesterId: true,
            addresseeId: true,
            status: true
        }
    });
    if (!friendship) {
        return { ok: false, code: 404, message: 'Friendship not found.' };
    }
    if (friendship.status !== 'ACCEPTED') {
        return { ok: false, code: 403, message: 'Tickets require an accepted friendship.' };
    }
    if (friendship.requesterId !== userId && friendship.addresseeId !== userId) {
        return { ok: false, code: 403, message: 'Not a participant in this friendship.' };
    }
    const counterpartyId = friendship.requesterId === userId
        ? friendship.addresseeId
        : friendship.requesterId;
    return { ok: true, friendship, counterpartyId };
}

async function _verifyTicketParticipant(prisma, ticketId, userId) {
    const ticket = await prisma.ticket.findUnique({ where: { id: ticketId } });
    if (!ticket) return { ok: false, code: 404, message: 'Ticket not found.' };
    if (ticket.creatorId !== userId && ticket.counterpartyId !== userId) {
        return { ok: false, code: 403, message: 'Not a participant in this ticket.' };
    }
    return { ok: true, ticket };
}

// A ticket with a business shows the business, not its staff: only a ticket
// between two friends carries badges.
const _addSenderBadges = (prisma, ticket, messages) =>
    ticket.friendshipId ? addTeamBadges(prisma, messages.map((m) => m.sender)) : null;

function _eventCardContent(ticket, eventType) {
    switch (eventType) {
        case 'CREATED':   return `Created ticket "${ticket.name}" — ${ticket.type} ${ticket.targetAmount} ${ticket.targetCurrency}`;
        case 'CLOSED':    return `Closed ticket "${ticket.name}"`;
        case 'CANCELLED': return `Cancelled ticket "${ticket.name}"`;
        case 'REOPENED':  return `Reopened ticket "${ticket.name}"`;
        default:          return `Ticket "${ticket.name}" updated`;
    }
}

// =============================================================================
// 1. CREATE TICKET
//
// POST /api/tickets
// Body: { friendshipId, name, type, targetAmount, targetCurrency, memo? }
// =============================================================================
exports.createTicket = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');

    try {
        const userId = req.user.id;
        const {
            friendshipId, businessProfileId, name, type, targetAmount,
            targetCurrency, memo, deliveryTerms, dueDate,
            productId, customerNotes
        } = req.body;
        let escrowAmount = req.body.escrowAmount;

        // ── Validation ──────────────────────────────────────────────────────
        // Either friendshipId (friendship mode) or businessProfileId (business
        // mode) must be present, but not neither.
        if (!friendshipId && !businessProfileId) {
            return res.status(400).json({
                success: false,
                message: 'Either friendshipId or businessProfileId is required.'
            });
        }
        if (!name || !type || targetAmount == null || !targetCurrency) {
            return res.status(400).json({
                success: false,
                message: 'name, type, targetAmount, targetCurrency are required.'
            });
        }
        const cleanName = String(name).trim();
        if (cleanName.length === 0 || cleanName.length > 80) {
            return res.status(400).json({ success: false, message: 'name must be 1–80 chars.' });
        }
        const refusal = await checkName(prisma, { name: cleanName, kind: THING, userId });
        if (refusal) return res.status(400).json({ success: false, ...refusal });
        if (!VALID_TYPES.has(type)) {
            return res.status(400).json({ success: false, message: `type must be one of: ${[...VALID_TYPES].join(', ')}` });
        }
        const amt = Number(targetAmount);
        if (!Number.isFinite(amt) || amt <= 0) {
            return res.status(400).json({ success: false, message: 'targetAmount must be a positive number.' });
        }
        const currency = String(targetCurrency).trim().toUpperCase();
        if (currency.length === 0 || currency.length > 8) {
            return res.status(400).json({ success: false, message: 'targetCurrency must be 1–8 chars.' });
        }
        const cleanMemo = memo ? String(memo).trim().slice(0, 500) : null;

        // ── Authorization + mode resolution ──────────────────────────────────
        // friendship mode: counterparty derived from the friendship.
        // business  mode: counterparty = the business owner.
        let counterpartyId;
        let resolvedFriendshipId = null;
        let resolvedBusinessProfileId = null;
        let friendshipAuth = null;

        if (friendshipId) {
            const auth = await _verifyFriendshipParticipant(prisma, friendshipId, userId);
            if (!auth.ok) return res.status(auth.code).json({ success: false, message: auth.message });
            if (await userBlocks.isBlockedBetween(prisma, userId, auth.counterpartyId)) return userBlocks.refuse(res);
            counterpartyId = auth.counterpartyId;
            resolvedFriendshipId = friendshipId;
            friendshipAuth = auth;
        } else {
            // Business-mode ticket (bypasses friendship requirement).
            const bizProfile = await prisma.businessProfile.findUnique({
                where: { id: businessProfileId },
                select: { id: true, userId: true, businessName: true }
            });
            if (!bizProfile) {
                return res.status(404).json({ success: false, message: 'Business not found.' });
            }
            if (bizProfile.userId === userId) {
                return res.status(400).json({ success: false, message: 'Cannot open a ticket with your own business.' });
            }
            counterpartyId = bizProfile.userId;
            resolvedBusinessProfileId = bizProfile.id;
        }

        if (resolvedBusinessProfileId && productId) {
            const product = await prisma.businessProduct.findUnique({
                where: { id: productId },
                select: { id: true, businessProfileId: true, isActive: true, priceUsdc: true }
            });
            if (!product || product.businessProfileId !== resolvedBusinessProfileId) {
                return res.status(404).json({ success: false, message: 'Product not found.' });
            }
            if (!product.isActive) {
                return res.status(409).json({ success: false, message: 'This product is no longer available.' });
            }
            if (!escrowAmount) {
                // A product priced only in cedis has no USDC price (priceUsdc
                // NULL). This escrow is USDC, so it is refused with a code
                // rather than read as 0 or converted from the cedi price.
                if (product.priceUsdc === null || product.priceUsdc === undefined) {
                    return res.status(422).json({
                        success: false,
                        code: 'USDC_PRICE_UNAVAILABLE',
                        message: 'This item is priced in cedis only. Pay for it in cedis.',
                    });
                }
                escrowAmount = Number(product.priceUsdc);
            }
            // An ESCROW ticket for a product is an order for it: a sold-out
            // dish is refused before the ticket and its escrow exist. Other
            // ticket types order nothing, so asking about one stays possible.
            if (type === 'ESCROW' && sendOrderRefusal(res, await findOrderRefusal(prisma, {
                businessProfileId: resolvedBusinessProfileId, productIds: [productId], refuseOutOfStock: true,
            }))) return undefined;
        }

        // ── ESCROW pre-validation (before creating the ticket) ────────────────
        if (type === 'ESCROW' && (!escrowAmount || Number(escrowAmount) <= 0)) {
            return res.status(400).json({
                success: false,
                message: 'escrowAmount is required for ESCROW-type tickets.'
            });
        }

        // ── Create ──────────────────────────────────────────────────────────
        const ticket = await prisma.ticket.create({
            data: {
                friendshipId: resolvedFriendshipId,
                businessProfileId: resolvedBusinessProfileId,
                creatorId: userId,
                counterpartyId,
                name: cleanName,
                type,
                targetAmount: amt,
                targetCurrency: currency,
                memo: cleanMemo
            }
        });

        // Inject TICKET_LINK event card into the parent friendship chat so
        // both parties see the deep-link tile in their main feed. Friendship
        // mode only — business-mode tickets have no friendship feed.
        let eventCard = null;
        if (resolvedFriendshipId) {
            eventCard = await prisma.directMessage.create({
                data: {
                    friendshipId: resolvedFriendshipId,
                    senderId: userId,
                    receiverId: counterpartyId,
                    content: _eventCardContent(ticket, 'CREATED'),
                    messageType: 'TICKET_LINK',
                    metadata: {
                        ticketId: ticket.id,
                        ticketName: ticket.name,
                        ticketType: ticket.type,
                        ticketStatus: ticket.status,
                        eventType: 'CREATED',
                        targetAmount: ticket.targetAmount.toString(),
                        targetCurrency: ticket.targetCurrency
                    }
                }
            });

            // Bubble friendship to top of chat list
            await prisma.friendship.update({
                where: { id: resolvedFriendshipId },
                data: { updatedAt: new Date() }
            });
        }

        // ── Auto-create SmartEscrow for ESCROW-type tickets ───────────────────
        // payer = ticket creator (pays); payee = counterparty (delivers).
        if (type === 'ESCROW') {
            let escrow;
            try {
                escrow = await escrowService.createEscrow(prisma, {
                    ticketId: ticket.id,
                    payerId: userId,
                    payeeId: counterpartyId,
                    amountUsdc: Number(escrowAmount),
                    deliveryTerms: deliveryTerms || null,
                    dueDate: dueDate ? new Date(dueDate) : null
                });
            } catch (escrowErr) {
                // Roll back the just-created ticket so we don't orphan it.
                await prisma.ticket.delete({ where: { id: ticket.id } }).catch(() => {});
                return res.status(400).json({ success: false, message: escrowErr.message });
            }

            let businessOrder = null;
            if (resolvedBusinessProfileId) {
                try {
                    businessOrder = await businessOrderService.createOrder(prisma, {
                        businessProfileId: resolvedBusinessProfileId,
                        customerId:        userId,
                        productId:         productId || null,
                        escrowId:          escrow.id,
                        ticketId:          ticket.id,
                        amountUsdc:        Number(escrowAmount),
                        title:             cleanName,
                        description:       cleanMemo || null,
                        customerNotes:     customerNotes || null
                    });
                } catch (orderErr) {
                    // Sold out since the check above: withdraw the unfunded
                    // escrow and its ticket, so nobody pays for no order.
                    if (orderErr instanceof OrderAvailabilityError) {
                        await prisma.$transaction([
                            prisma.smartEscrow.delete({ where: { id: escrow.id, status: 'DRAFT' } }),
                            prisma.ticket.delete({ where: { id: ticket.id } }),
                        ]);
                        return sendOrderRefusal(res, orderErr);
                    }
                    logger.error({ err: orderErr }, '[createTicket] BusinessOrder creation failed');
                }
            }

            if (businessOrder && resolvedBusinessProfileId) {
                const notificationService = req.app.get('notificationService');
                const bizProfile = await prisma.businessProfile.findUnique({
                    where: { id: resolvedBusinessProfileId },
                    select: { userId: true, businessName: true }
                });
                if (bizProfile && notificationService) {
                    // In cedis only (services/merchantCediText.js): a ticket order is
                    // kept in USDC, so its cedi value at the current rate, or no amount.
                    const amountText = await cediTextFor(prisma, { usdc: escrowAmount });
                    setImmediate(() => {
                        notificationService.sendNotification({
                            userId:   bizProfile.userId,
                            title:    'New Order',
                            body:     amountText ? `${cleanName} · ${amountText}. Awaiting payment.` : `${cleanName}. Awaiting payment.`,
                            category: 'GENERAL',
                            actionPayload: {
                                // The app's owner surface for this (there is no
                                // '/business/orders' route: it matched /business/:bizId).
                                route:   '/business/notifications',
                                action:  'VIEW_BUSINESS_ORDER',
                                orderId: businessOrder.id
                            }
                        }).catch((e) => logger.error({ err: e }, '[createTicket] notification'));
                    });
                }

                // Persistent owner-facing feed (Business Portal) + best-effort socket nudge.
                setImmediate(() => {
                    bizNotificationService.notifyOrderEvent(prisma, {
                        escrowId: escrow.id,
                        type: 'NEW_ORDER'
                    }).catch((e) => logger.error({ err: e }, '[createTicket] biz notif'));
                });
                if (io && bizProfile) {
                    io.to(`user_${bizProfile.userId}`).emit('biz_notification', { type: 'NEW_ORDER' });
                }
            }

            // ── Sockets ──────────────────────────────────────────────────────
            if (io) {
                io.to(`user_${userId}`).emit('ticket_created', { ticket });
                io.to(`user_${counterpartyId}`).emit('ticket_created', { ticket });
                if (resolvedFriendshipId && eventCard) {
                    io.to(`friend_chat_${resolvedFriendshipId}`).emit('friend_message', {
                        ...eventCard,
                        eventCard: true
                    });
                }
            }

            return res.status(201).json({ success: true, ticket, escrow, businessOrder: businessOrder || null });
        }

        // ── Sockets (non-escrow) ─────────────────────────────────────────────
        if (io) {
            io.to(`user_${userId}`).emit('ticket_created', { ticket });
            io.to(`user_${counterpartyId}`).emit('ticket_created', { ticket });
            if (resolvedFriendshipId && eventCard) {
                io.to(`friend_chat_${resolvedFriendshipId}`).emit('friend_message', {
                    ...eventCard,
                    eventCard: true
                });
            }
        }

        return res.status(201).json({ success: true, ticket });
    } catch (err) {
        logger.error({ err: err }, '[createTicket] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 2. LIST TICKETS — paginated, three modes
//
// GET /api/tickets?friendshipId=&businessProfileId=&status=&cursor=&limit=
//
//   MODE 1 — friendshipId provided : tickets in that friendship (legacy).
//   MODE 2 — businessProfileId provided : tickets for that business (owner or
//            a ticket participant may view).
//   MODE 3 — neither provided : the caller's own tickets ("My Deals").
// =============================================================================
exports.listTickets = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const { friendshipId, businessProfileId, status } = req.query;
        const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
        const cursor = req.query.cursor || null;

        let where;

        if (friendshipId) {
            // ── MODE 1 — friendship tickets (unchanged behavior) ──────────────
            const auth = await _verifyFriendshipParticipant(prisma, friendshipId, userId);
            if (!auth.ok) return res.status(auth.code).json({ success: false, message: auth.message });
            where = { friendshipId };
        } else if (businessProfileId) {
            // ── MODE 2 — business tickets ─────────────────────────────────────
            // The owner sees all of the business's tickets. Anyone else sees
            // only the tickets they are part of: having one ticket with a
            // business never opens the other customers' tickets.
            const bizProfile = await prisma.businessProfile.findUnique({
                where: { id: businessProfileId },
                select: { id: true, userId: true }
            });
            if (!bizProfile) {
                return res.status(404).json({ success: false, message: 'Business not found.' });
            }
            where = { businessProfileId };
            if (bizProfile.userId !== userId && !(await require('../services/businessActor').testingOwnerId(prisma, req, businessProfileId))) {
                const own = { businessProfileId, OR: [{ creatorId: userId }, { counterpartyId: userId }] };
                const participantTicket = await prisma.ticket.findFirst({ where: own, select: { id: true } });
                if (!participantTicket) {
                    return res.status(403).json({ success: false, message: 'Not authorized to view this business\'s tickets.' });
                }
                where = own;
            }
        } else {
            // ── MODE 3 — "My Deals": all tickets the caller participates in ───
            where = { OR: [{ creatorId: userId }, { counterpartyId: userId }] };
        }

        // Shared status filter (all three modes).
        if (status) {
            const upper = String(status).toUpperCase();
            if (!VALID_STATUSES.has(upper)) {
                return res.status(400).json({ success: false, message: `status must be one of: ${[...VALID_STATUSES].join(', ')}` });
            }
            where.status = upper;
        }

        const tickets = await prisma.ticket.findMany({
            where,
            orderBy: { lastActivityAt: 'desc' },
            take: limit + 1,
            include: {
                smartEscrow: { select: { id: true, status: true, amountUsdc: true, feeUsdc: true } }
            },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {})
        });

        const hasMore = tickets.length > limit;
        const slice = hasMore ? tickets.slice(0, limit) : tickets;
        const nextCursor = hasMore ? slice[slice.length - 1].id : null;

        return res.status(200).json({
            success: true,
            tickets: slice,
            hasMore,
            nextCursor
        });
    } catch (err) {
        logger.error({ err: err }, '[listTickets] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 3. TICKET DETAIL — full ticket + last 50 messages (chronological)
//
// GET /api/tickets/:id
// =============================================================================
exports.getTicket = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const { id } = req.params;

        const auth = await _verifyTicketParticipant(prisma, id, userId);
        if (!auth.ok) return res.status(auth.code).json({ success: false, message: auth.message });

        const messages = await prisma.ticketMessage.findMany({
            where: { ticketId: id },
            orderBy: { createdAt: 'desc' },
            take: 50,
            include: {
                sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } }
            }
        });

        await _addSenderBadges(prisma, auth.ticket, messages);
        return res.status(200).json({
            success: true,
            ticket: auth.ticket,
            messages: messages.reverse() // chronological for client
        });
    } catch (err) {
        logger.error({ err: err }, '[getTicket] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 4. SEND TICKET MESSAGE — text or rich-media (reuses Phase UI-3 fields)
//
// POST /api/tickets/:id/messages
// Body: {
//   content?, type?, metadata?,
//   mediaUrl?, mediaType?, mediaMimeType?, mediaSize?,
//   mediaDuration?, mediaWaveformPeaks?, linkPreview?,
//   // B-6 reply-to support
//   replyToId?, replyToText?, replyToSenderName?,
//   localId?   // the client's own id for this message. Sending it again answers
//              // with the first message (services/chat/sendOnce.js).
// }
// =============================================================================
exports.sendTicketMessage = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');
    const linkPreviewService = req.app.get('linkPreviewService');

    try {
        const userId = req.user.id;
        const { id } = req.params;
        const {
            content, type, metadata,
            mediaUrl, mediaType, mediaMimeType, mediaSize,
            mediaDuration, mediaWaveformPeaks, linkPreview,
            replyToId, replyToText, replyToSenderName
        } = req.body;
        const key = readLocalId(req.body.localId);
        if (!key.ok) return res.status(400).json({ success: false, ...LOCAL_ID_REFUSAL });

        const auth = await _verifyTicketParticipant(prisma, id, userId);
        if (!auth.ok) return res.status(auth.code).json({ success: false, message: auth.message });

        // A repeated send gets the first message and goes no further, also when
        // the ticket was closed after it was stored.
        const once = {
            scope: { ticketId: id, senderId: userId }, localId: key.localId,
            include: { sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } }
        };
        const sent = await findSent(prisma.ticketMessage, once);
        if (sent) await _addSenderBadges(prisma, auth.ticket, [sent]);
        if (sent) return res.status(201).json({ success: true, message: sent });

        // A ticket between two friends is their chat. A ticket with a business
        // is about an order, and a block does not close it.
        if (auth.ticket.friendshipId
            && await userBlocks.isBlockedBetween(prisma, auth.ticket.creatorId, auth.ticket.counterpartyId)) {
            return userBlocks.refuse(res);
        }
        if (auth.ticket.status !== 'OPEN') {
            return res.status(409).json({
                success: false,
                message: `Cannot post to a ${auth.ticket.status.toLowerCase()} ticket.`
            });
        }

        const finalType = (type || 'TEXT').toString().toUpperCase();
        if (!VALID_MESSAGE_TYPES.has(finalType)) {
            return res.status(400).json({ success: false, message: `type must be one of: ${[...VALID_MESSAGE_TYPES].join(', ')}` });
        }
        const isMedia = ['IMAGE', 'VIDEO', 'DOCUMENT', 'AUDIO', 'LINK'].includes(finalType);
        if (!isMedia && (!content || !content.trim())) {
            return res.status(400).json({ success: false, message: 'content required for text messages.' });
        }
        if (isMedia && !mediaUrl) {
            return res.status(400).json({ success: false, message: 'mediaUrl required for media messages.' });
        }

        // The readers' phones load this address by themselves.
        if (!mayCarry({ type: finalType, content, mediaUrl })) return res.status(400).json({ success: false, ...REFUSED });

        const resolvedLinkPreview = await previewFor(prisma, { type: finalType, content, mediaUrl, linkPreview }, linkPreviewService);

        const { message, repeated } = await createOnce(prisma.ticketMessage, {
            ...once,
            data: {
                type: finalType,
                content: content ? String(content).trim() : null,
                metadata: metadata || null,
                mediaUrl: mediaUrl || null,
                mediaType: mediaType || null,
                mediaMimeType: mediaMimeType || null,
                mediaSize: typeof mediaSize === 'number' ? mediaSize : null,
                mediaDuration: typeof mediaDuration === 'number' ? mediaDuration : null,
                mediaWaveformPeaks: Array.isArray(mediaWaveformPeaks) ? mediaWaveformPeaks : null,
                linkPreview: resolvedLinkPreview,
                // B-6 reply-to support
                replyToId: replyToId || null,
                replyToText: replyToText || null,
                replyToSenderName: replyToSenderName || null
            }
        });
        await _addSenderBadges(prisma, auth.ticket, [message]);
        if (repeated) return res.status(201).json({ success: true, message });

        // Bump lastActivityAt so the dashboard re-sorts.
        await prisma.ticket.update({
            where: { id },
            data: { lastActivityAt: new Date() }
        });

        if (io) {
            const payload = { ...message, ticketId: id };
            io.to(`ticket_${id}`).emit('ticket_message', payload);
            // Also push to both users' personal rooms so they get a
            // notification badge even if neither has the workspace open.
            io.to(`user_${auth.ticket.creatorId}`).emit('ticket_message', payload);
            io.to(`user_${auth.ticket.counterpartyId}`).emit('ticket_message', payload);
        }

        return res.status(201).json({ success: true, message });
    } catch (err) {
        logger.error({ err: err }, '[sendTicketMessage] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 5. CHANGE TICKET STATUS — close / cancel / reopen
//
// PATCH /api/tickets/:id/status
// Body: { status: 'CLOSED' | 'CANCELLED' | 'OPEN' }
// =============================================================================
exports.changeTicketStatus = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');

    try {
        const userId = req.user.id;
        const { id } = req.params;
        const { status } = req.body;

        const targetStatus = String(status || '').toUpperCase();
        if (!VALID_STATUSES.has(targetStatus)) {
            return res.status(400).json({ success: false, message: `status must be one of: ${[...VALID_STATUSES].join(', ')}` });
        }

        const auth = await _verifyTicketParticipant(prisma, id, userId);
        if (!auth.ok) return res.status(auth.code).json({ success: false, message: auth.message });

        // Forbid no-op transitions and explicit logical regressions:
        //   CLOSED  → only OPEN (reopen)
        //   CANCELLED → only OPEN (reopen)
        //   OPEN → CLOSED or CANCELLED
        const current = auth.ticket.status;
        if (current === targetStatus) {
            return res.status(409).json({ success: false, message: `Ticket already ${current}.` });
        }
        if (current === 'OPEN' && targetStatus === 'OPEN') {
            return res.status(409).json({ success: false, message: 'Already open.' });
        }
        if ((current === 'CLOSED' || current === 'CANCELLED') && targetStatus !== 'OPEN') {
            return res.status(409).json({
                success: false,
                message: `Cannot move from ${current} to ${targetStatus}; reopen first.`
            });
        }

        // Finishing a deal is always possible. In a block it sends the other
        // person no chat card, and reopening one would be new contact.
        const blocked = Boolean(auth.ticket.friendshipId)
            && await userBlocks.isBlockedBetween(prisma, auth.ticket.creatorId, auth.ticket.counterpartyId);
        if (blocked && targetStatus === 'OPEN') return userBlocks.refuse(res);

        const data = {
            status: targetStatus,
            updatedAt: new Date(),
            lastActivityAt: new Date()
        };
        if (targetStatus === 'CLOSED') data.closedAt = new Date();
        if (targetStatus === 'CANCELLED') data.cancelledAt = new Date();
        if (targetStatus === 'OPEN') {
            data.closedAt = null;
            data.cancelledAt = null;
        }

        const ticket = await prisma.ticket.update({ where: { id }, data });

        // Inject status-change event card into parent friendship chat.
        // Friendship mode only — business-mode tickets have no friendship feed.
        const eventType = targetStatus === 'OPEN' ? 'REOPENED' : targetStatus;
        let eventCard = null;
        if (ticket.friendshipId && !blocked) {
            eventCard = await prisma.directMessage.create({
                data: {
                    friendshipId: ticket.friendshipId,
                    senderId: userId,
                    receiverId: ticket.creatorId === userId ? ticket.counterpartyId : ticket.creatorId,
                    content: _eventCardContent(ticket, eventType),
                    messageType: 'TICKET_LINK',
                    metadata: {
                        ticketId: ticket.id,
                        ticketName: ticket.name,
                        ticketType: ticket.type,
                        ticketStatus: ticket.status,
                        eventType,
                        targetAmount: ticket.targetAmount.toString(),
                        targetCurrency: ticket.targetCurrency
                    }
                }
            });
        }

        if (io) {
            io.to(`user_${ticket.creatorId}`).emit('ticket_status_changed', { ticket });
            io.to(`user_${ticket.counterpartyId}`).emit('ticket_status_changed', { ticket });
            if (ticket.friendshipId && eventCard) {
                io.to(`friend_chat_${ticket.friendshipId}`).emit('friend_message', {
                    ...eventCard,
                    eventCard: true
                });
            }
        }

        return res.status(200).json({ success: true, ticket });
    } catch (err) {
        logger.error({ err: err }, '[changeTicketStatus] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// =============================================================================
// 6. PRESENCE PING — broadcast that the caller opened/closed the ticket window
//
// POST /api/tickets/:id/presence
// Body: { viewing: true | false }
// =============================================================================
exports.pingPresence = async (req, res) => {
    const prisma = req.app.get('prisma');
    const io = req.app.get('socketio');

    try {
        const userId = req.user.id;
        const { id } = req.params;
        const viewing = req.body && req.body.viewing === true;

        const auth = await _verifyTicketParticipant(prisma, id, userId);
        if (!auth.ok) return res.status(auth.code).json({ success: false, message: auth.message });

        const visible = !auth.ticket.friendshipId
            || await userBlocks.signalsAllowed(prisma, auth.ticket.creatorId, auth.ticket.counterpartyId);
        if (io && visible) {
            const payload = {
                ticketId: id,
                friendshipId: auth.ticket.friendshipId,
                userId,
                viewing
            };
            io.to(`user_${auth.ticket.creatorId}`).emit('ticket_presence_update', payload);
            io.to(`user_${auth.ticket.counterpartyId}`).emit('ticket_presence_update', payload);
            // Business-mode tickets have no friendship feed — guard against
            // emitting to a `friend_chat_null` room.
            if (auth.ticket.friendshipId) {
                io.to(`friend_chat_${auth.ticket.friendshipId}`).emit('ticket_presence_update', payload);
            }
        }

        return res.status(200).json({ success: true });
    } catch (err) {
        logger.error({ err: err }, '[pingPresence] error');
        return res.status(500).json({ success: false, message: err.message });
    }
};
