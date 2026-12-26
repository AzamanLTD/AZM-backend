// routes/conversationRoutes.js
// =============================================================================
// AZAMAN — CONVERSATION ROUTES (Native Client API)
// Mounted at /api/conversations. Provides conversation-based endpoints for
// the native Android/KMP client (as opposed to the trade-based /api/chat routes).
//
// Endpoints:
//   GET  /:conversationId/messages                    — paginated message history
//   POST /:conversationId/messages                    — send message (TEXT, MONEY_SEND, MONEY_REQUEST, ESCROW_TICKET)
//   POST /:conversationId/messages/:messageId/accept-money
//   POST /:conversationId/messages/:messageId/decline-money
//   POST /:conversationId/messages/:messageId/fund-escrow
//   POST /:conversationId/messages/:messageId/release-escrow
//   POST /:conversationId/messages/:messageId/dispute-escrow
//
// r36/P0 — ALL financial behavior is delegated to the canonical
// ConversationMoneyService: amounts come from a durable structured ticket
// (never parsed from message text), the financial counterparty is derived
// from durable conversation membership, and every transition is an atomic
// conditional claim binding messageId to the URL conversationId. This file
// is a thin adapter: participant verification, envelope preservation, and
// broadcast wiring only.
// =============================================================================

const express = require('express');
const { personName } = require('../services/names/personName');
const router = express.Router();
const crypto = require('crypto');
const logger = require('../src/config/logger');
const { Prisma } = require('@prisma/client');
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { carriesSticker, STICKER_REFUSAL } = require('../services/ordinaryChatMessage');
const { ConversationMoneyService } = require('../services/conversationMoneyService');
const userBlocks = require('../services/userBlockService');
const { withReadMarks } = require('../services/privacyChoices');
const { LOCAL_ID_REFUSAL, readLocalId, findSent, createOnce } = require('../services/chat/sendOnce');
const { addTeamBadges } = require('../services/teamBadgeService');
const { requireKyc } = require('../middleware/requireKyc');
const { require2FA } = require('../middleware/require2FA');

// Money that leaves the caller through a conversation carries the same gates
// as the dedicated money routes: VERIFIED identity, then a second factor.
// Plain messages, requests, declines and disputes move nothing and keep the
// session gate.
function moneyGate(kycAction) {
    return (req, res, next) => requireKyc(kycAction)(req, res, (err) => {
        if (err) return next(err);
        return require2FA()(req, res, next);
    });
}
const p2pMoneyGate = moneyGate('p2p');
const payMoneyGate = moneyGate('pay');

// POST /:conversationId/messages carries every message type; only MONEY_SEND
// moves money at send time.
function moneySendGate(req, res, next) {
    if (req.body && req.body.type === 'MONEY_SEND' && !req.body.e2ee) return p2pMoneyGate(req, res, next);
    return next();
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const _personalRoomHash = (uid1, uid2) => {
    const sorted = [String(uid1), String(uid2)].sort();
    return crypto.createHash('sha256').update(sorted.join('_')).digest('hex').slice(0, 32);
};

// Verify the user is a participant in the conversation
async function _verifyParticipant(prisma, conversationId, userId) {
    const conv = await prisma.conversation.findUnique({
        where: { id: conversationId },
        include: { participants: { select: { id: true, username: true, displayName: true } } }
    });
    if (!conv) return { ok: false, status: 404, message: 'Conversation not found.' };
    const isParticipant = conv.participants.some(p => p.id === userId);
    if (!isParticipant) return { ok: false, status: 403, message: 'Not a participant in this conversation.' };
    return { ok: true, conv };
}

// Format a message for the API response. Financial messages are enriched with
// their durable structured ticket — the fields the client contract pretends
// existed are now backed by real data (additive: they were always null before).
function _formatMessage(msg, ticket) {
    return {
        id: msg.id,
        localId: msg.localId || null,
        conversationId: msg.conversationId,
        senderId: msg.sender?.id || msg.senderId,
        senderName: personName(msg.sender, 'Unknown'),
        senderTeamBadge: msg.sender?.teamBadge || null,
        text: msg.content,
        type: msg.messageType,
        status: ticket?.status || msg.status || 'sent',
        createdAt: msg.createdAt,
        moneyAmount: ticket ? new Prisma.Decimal(ticket.amount).toFixed(2) : null, // display string (legacy envelope)
        moneyAmountExact: ticket ? new Prisma.Decimal(ticket.amount).toFixed(8) : null, // r38/P1 — exact machine value
        moneyDirection: null,
        moneyStatus: ticket ? ticket.status : null,
        // E2EE (r40): opaque envelope relay. When present the message body is
        // ciphertext the server cannot decrypt (docs/e2ee-protocol.md §8).
        isE2EE: !!(msg.e2eeEnvelope),
        e2eeEnvelope: msg.e2eeEnvelope || null,
        escrowTicket: ticket && ticket.kind === 'ESCROW_TICKET'
            ? {
                amount: new Prisma.Decimal(ticket.amount).toFixed(2), // display
                amountExact: new Prisma.Decimal(ticket.amount).toFixed(8), // r38/P1 — exact machine value
                currency: ticket.currency,
                status: ticket.status,
            }
            : null,
    };
}

// A business chat shows the business, not its staff, so it carries no badge.
const _addSenderBadges = (prisma, conv, messages) =>
    conv.type === 'BUSINESS' ? null : addTeamBadges(prisma, messages.map((m) => m.sender));

const _getService = (req) => new ConversationMoneyService({
    prisma: req.app.get('prisma'),
    io: req.app.get('socketio'),
    emitBalanceUpdate: req.app.get('emitBalanceUpdate'),
    pushIfOffline: req.app.get('pushIfOffline'),
});

// ── Routes ───────────────────────────────────────────────────────────────────

// 1. GET message history (paginated)
router.get('/:conversationId/messages', protect, async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const { conversationId } = req.params;
        const userId = req.user.id;
        const page = parseInt(req.query.page) || 1;
        const limit = Math.min(parseInt(req.query.limit) || 50, 100);
        const skip = (page - 1) * limit;

        const check = await _verifyParticipant(prisma, conversationId, userId);
        if (!check.ok) return res.status(check.status).json({ success: false, message: check.message });

        const [messages, total] = await Promise.all([
            prisma.message.findMany({
                where: { conversationId },
                orderBy: { createdAt: 'desc' },
                skip,
                take: limit,
                include: { sender: { select: { id: true, username: true, displayName: true } } }
            }),
            prisma.message.count({ where: { conversationId } })
        ]);

        await _addSenderBadges(prisma, check.conv, messages);

        // Enrich financial messages with their durable structured tickets.
        const tickets = await prisma.conversationMoneyTicket.findMany({
            where: { messageId: { in: messages.map(m => m.id) } },
        });
        const ticketByMessage = new Map(tickets.map(t => [t.messageId, t]));
        const others = check.conv.participants.filter(p => p.id !== userId);
        const visible = others.length === 1 ? await withReadMarks(prisma, userId, others[0].id, messages) : messages;

        res.json({
            success: true,
            data: visible.map(m => _formatMessage(m, ticketByMessage.get(m.id))),
            pagination: { page, limit, total, pages: Math.ceil(total / limit) }
        });
    } catch (err) {
        logger.error({ err }, '[conversationRoutes] GET messages error');
        res.status(500).json({ success: false, message: 'Server error.' });
    }
});

// 2. POST send message (supports TEXT, MONEY_SEND, MONEY_REQUEST, ESCROW_TICKET)
router.post('/:conversationId/messages', protectActive, moneySendGate, async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const { conversationId } = req.params;
        const userId = req.user.id;
        const { type, text, replyTo } = req.body;

        const check = await _verifyParticipant(prisma, conversationId, userId);
        if (!check.ok) return res.status(check.status).json({ success: false, message: check.message });
        const { conv } = check;

        // Trade and business chats take no stickers.
        if (conv.type !== 'PERSONAL' && carriesSticker(req.body)) {
            return res.status(400).json({ success: false, ...STICKER_REFUSAL });
        }

        // Sending a localId again answers with the first message and tells
        // nobody. Money requests are repeated by clientRequestId instead.
        const isMessage = Boolean(req.body.e2ee || type === 'TEXT' || type === undefined);
        const key = readLocalId(req.body.localId);
        if (isMessage && !key.ok) return res.status(400).json({ success: false, ...LOCAL_ID_REFUSAL });
        const once = {
            scope: { conversationId, senderId: userId }, localId: key.localId,
            include: { sender: { select: { id: true, username: true, displayName: true } } }
        };
        const sent = isMessage ? await findSent(prisma.message, once) : null;
        if (sent) await _addSenderBadges(prisma, conv, [sent]);
        if (sent) return res.status(201).json({ success: true, data: _formatMessage(sent) });

        // A plain or encrypted message does not pass a block. Money is checked
        // by its service, after a repeat of a request that already went through.
        const other = conv.type === 'PERSONAL' && conv.participants.find(p => p.id !== userId);
        if (other && isMessage
            && await userBlocks.isBlockedBetween(prisma, userId, other.id)) {
            return userBlocks.refuse(res);
        }

        // ── E2EE message (r40): the server relays an opaque ciphertext
        // envelope and persists NO plaintext (docs/e2ee-protocol.md §8).
        if (req.body.e2ee) {
            if (String(process.env.AZM_E2EE_ENABLED || '').toLowerCase() !== 'true') {
                return res.status(503).json({ success: false, code: 'E2EE_NOT_AVAILABLE',
                    message: 'E2EE is not yet available on this deployment.' });
            }
            const envelope = req.body.e2ee;
            const INVALID = { success: false, message: 'Invalid E2EE envelope.' };
            if (!envelope || typeof envelope !== 'object'
                || envelope.v !== 1
                || typeof envelope.deviceId !== 'string'
                || typeof envelope.ik !== 'string'
                || typeof envelope.ct !== 'string' || typeof envelope.nonce !== 'string'
                || !envelope.h || typeof envelope.h !== 'object'
                || typeof envelope.h.dh !== 'string') {
                return res.status(400).json(INVALID);
            }
            // P1-E: the r40 protocol is PAIRWISE (one ratchet session per
            // device pair). Only PERSONAL conversations — exactly two
            // device-owning humans — can have a single envelope decryptable
            // by the peer. TRADE/BUSINESS conversations involve additional
            // parties or service identities with no registered devices, so
            // an envelope cannot be end-to-end for every reader. Reject
            // explicitly instead of advertising a capability that does not
            // exist.
            if (conv.type !== 'PERSONAL') {
                return res.status(400).json({ success: false, code: 'E2EE_NOT_PAIRWISE',
                    message: 'E2EE is only supported for personal (pairwise) conversations.' });
            }
            // P1-F: the authenticated API caller must OWN the cryptographic
            // sender identity in the envelope. The server stays blind to
            // plaintext, but the deviceId + identity key must belong to one
            // of the caller's ACTIVE registered devices — a forged deviceId
            // or mismatched identity key is rejected before persistence.
            const senderDevice = await prisma.e2eeDevice.findFirst({
                where: { userId, isActive: true, deviceId: envelope.deviceId },
                orderBy: { updatedAt: 'desc' },
            });
            if (!senderDevice || senderDevice.identityPublicKey !== envelope.ik) {
                return res.status(403).json({ success: false, code: 'E2EE_SENDER_IDENTITY_MISMATCH',
                    message: 'E2EE envelope sender identity does not match an active registered device.' });
            }
            // Shape/size bounds only — the server cannot and must not inspect
            // the encrypted content.
            if (text !== undefined && text !== null && String(text).length > 0) {
                return res.status(400).json({ success: false, message: 'An E2EE message cannot also carry plaintext text.' });
            }
            const serialized = JSON.stringify(envelope);
            if (serialized.length > 131072) {
                return res.status(400).json({ success: false, message: 'E2EE envelope too large.' });
            }
            const { message, repeated } = await createOnce(prisma.message, {
                ...once,
                data: {
                    messageType: 'TEXT',
                    content: '',
                    replyToId: replyTo || null,
                    e2eeEnvelope: envelope,
                }
            });
            await _addSenderBadges(prisma, conv, [message]);
            if (repeated) return res.status(201).json({ success: true, data: _formatMessage(message) });

            const io = req.app.get('socketio');
            if (io) {
                if (conv.type === 'PERSONAL') {
                    const other = conv.participants.find(p => p.id !== userId);
                    if (other) {
                        const hash = _personalRoomHash(userId, other.id);
                        io.to(`personal_${hash}`).emit('new_personal_message', _formatMessage(message));
                    }
                } else if (conv.type === 'GROUP') {
                    io.to(`group_${conversationId}`).emit('new_group_message', _formatMessage(message));
                }
            }
            return res.status(201).json({ success: true, data: _formatMessage(message) });
        }

        // ── TEXT message ── (legacy behavior preserved)
        if (type === 'TEXT' || type === undefined) {
            if (!text || !text.trim()) {
                return res.status(400).json({ success: false, message: 'Message text is required.' });
            }
            const { message, repeated } = await createOnce(prisma.message, {
                ...once,
                data: {
                    messageType: 'TEXT',
                    content: text.trim(),
                    replyToId: replyTo || null,
                }
            });
            await _addSenderBadges(prisma, conv, [message]);
            if (repeated) return res.status(201).json({ success: true, data: _formatMessage(message) });

            const io = req.app.get('socketio');
            if (io) {
                if (conv.type === 'PERSONAL') {
                    const other = conv.participants.find(p => p.id !== userId);
                    if (other) {
                        const hash = _personalRoomHash(userId, other.id);
                        io.to(`personal_${hash}`).emit('new_personal_message', _formatMessage(message));
                    }
                } else if (conv.type === 'GROUP') {
                    io.to(`group_${conversationId}`).emit('new_group_message', _formatMessage(message));
                }
            }
            return res.status(201).json({ success: true, data: _formatMessage(message) });
        }

        // ── MONEY flows — canonical service authority ──
        const service = _getService(req);
        const result = await service.sendMoney({
            user: req.user,
            conv,
            type,
            moneyAmount: req.body.moneyAmount,
            amount: req.body.amount,
            recipientId: req.body.recipientId,
            fromUserId: req.body.fromUserId,
            currency: req.body.currency,
            note: req.body.note,
            itemName: req.body.itemName,
            counterpartyId: req.body.counterpartyId,
            clientRequestId: req.body.clientRequestId,
        });

        await _addSenderBadges(prisma, conv, [result.message]);
        res.status(201).json({ success: true, data: _formatMessage(result.message, result.ticket) });
    } catch (err) {
        if (userBlocks.isCannotContact(err)) return userBlocks.refuse(res);
        logger.error({ err }, '[conversationRoutes] POST message error');
        const status = Number.isInteger(err.status) ? err.status : 400;
        res.status(status).json({ success: false, message: err.message || 'Server error.' });
    }
});

// ── Financial actions — thin adapters over ConversationMoneyService ─────────
// Every handler re-verifies participation, then delegates; the service binds
// messageId to the URL conversationId in the claim predicate itself.

const _action = (fn) => async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const { conversationId, messageId } = req.params;
        const userId = req.user.id;

        const check = await _verifyParticipant(prisma, conversationId, userId);
        if (!check.ok) return res.status(check.status).json({ success: false, message: check.message });

        const service = _getService(req);
        const result = await fn(service, {
            user: req.user,
            conversationId,
            messageId,
            reason: req.body?.reason,
        });

        await _addSenderBadges(prisma, check.conv, [result.message]);
        res.json({ success: true, data: _formatMessage(result.message, result.ticket) });
    } catch (err) {
        logger.error({ err }, `[conversationRoutes] ${fn.name} error`);
        const status = Number.isInteger(err.status) ? err.status : 400;
        res.status(status).json({ success: false, message: err.message || 'Server error.' });
    }
};

// 3. Accept a money request
router.post('/:conversationId/messages/:messageId/accept-money', protectActive, p2pMoneyGate,
    _action((s, a) => s.acceptMoney(a)));

// 4. Decline a money request
router.post('/:conversationId/messages/:messageId/decline-money', protectActive,
    _action((s, a) => s.declineMoney(a)));

// 5. Fund an escrow ticket
router.post('/:conversationId/messages/:messageId/fund-escrow', protectActive, payMoneyGate,
    _action((s, a) => s.fundEscrow(a)));

// 6. Release escrow funds
router.post('/:conversationId/messages/:messageId/release-escrow', protectActive, payMoneyGate,
    _action((s, a) => s.releaseEscrow(a)));

// 7. Dispute an escrow ticket
router.post('/:conversationId/messages/:messageId/dispute-escrow', protectActive,
    _action((s, a) => s.disputeEscrow(a)));

module.exports = router;
module.exports.moneySendGate = moneySendGate;
