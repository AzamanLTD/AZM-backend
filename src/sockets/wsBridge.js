// src/sockets/wsBridge.js
// =============================================================================
// Raw WebSocket Bridge Server
//
// Sits alongside the existing Socket.IO server and provides a raw WebSocket
// endpoint (/ws) for native clients (Android/KMP) that use Ktor's WebSocket
// client instead of Socket.IO.
//
// The bridge:
// 1. Authenticates by the JWT in the client's first message, with the same
//    live account checks as Socket.IO (src/sockets/socketAuth.js). A client
//    built earlier may still send it in the query string (?token=...).
// 2. Translates the Android client's kebab-case event format to the existing
//    Socket.IO service calls (same prisma models, same persistence)
// 3. Emits events back in the Android client's expected format
//
// Event mapping (Android → Backend):
//   authenticate         → the first message, { token }
//   message:send        → persisted here, in a conversation the sender is in
//   message:read        → mark_messages_read
//   typing:start        → typing_personal { isTyping: true }
//   typing:stop         → typing_personal { isTyping: false }
//   presence:heartbeat  → user_heartbeat
//
// Event mapping (Backend → Android):
//   new_personal_message → message:new
//   message_ack          → message:ack
//   message_delivered    → message:delivered
//   message_read         → message:read
//   user_typing_personal → typing:start / typing:stop
//   user_online          → presence:online
//   user_offline         → presence:offline
// =============================================================================

const WebSocket = require('ws');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const logger = require('../config/logger');
const { ordinaryType, carriesSticker, knownSticker, STICKER_REFUSAL } = require('../../services/ordinaryChatMessage');
const { createSocketAuthMiddleware } = require('./socketAuth');
const userBlocks = require('../../services/userBlockService');
const privacy = require('../../services/privacyChoices');
const { LOCAL_ID_REFUSAL, readLocalId, findSent, createOnce } = require('../../services/chat/sendOnce');
const { addTeamBadges } = require('../../services/teamBadgeService');

// How long a client that sent no token in its address has to send one.
const SIGN_IN_MS = 10_000;
// Messages one person may send over all their connections in one window. Past
// `max` they are dropped, past `close` the connection ends.
const MESSAGE_LIMIT = Object.freeze({ windowMs: 10_000, max: 60, close: 300 });

/** The token a client sent: in its address, or in its first message. */
async function tokenOf(ws, req) {
    const inAddress = new URL(req.url, 'http://localhost').searchParams.get('token');
    if (inAddress) return inAddress;
    return new Promise((resolve) => {
        const done = (token) => {
            clearTimeout(timer);
            ws.off('message', onMessage);
            ws.off('close', onClose);
            ws.pause();
            resolve(token);
        };
        const onClose = () => done(null);
        const onMessage = (raw) => {
            let first = null;
            try { first = JSON.parse(raw.toString()); } catch { /* not a sign-in */ }
            const token = first?.type === 'authenticate' ? first.payload?.token : null;
            // What came in the same breath is read once the client is let in.
            ws.early = [];
            ws.on('message', ws.keepEarly = (data) => { if (ws.early.length < MESSAGE_LIMIT.max) ws.early.push(data); });
            done(typeof token === 'string' && token ? token : null);
        };
        const timer = setTimeout(() => done(null), SIGN_IN_MS);
        ws.on('message', onMessage);
        ws.on('close', onClose);
        ws.resume();
    });
}

// The HTTP server is shared with Socket.IO, and Node hands every upgrade to
// both. The stock server answers 400 to a path that is not its own, which broke
// Socket.IO's WebSocket transport. This one leaves other paths alone, and emits
// 'connection' only for a client that `admit` lets in.
class BridgeServer extends WebSocket.Server {
    constructor(options, admit) {
        super(options);
        this.admit = admit;
    }

    handleUpgrade(req, socket, head, onAdmitted) {
        if (!this.shouldHandle(req)) return;

        // The handshake is answered before the account lookup because Socket.IO
        // ends any foreign upgrade still unanswered after one second. Until the
        // client is admitted it is paused and registered nowhere, so it can
        // neither act nor receive; frames it sent early are read afterwards.
        super.handleUpgrade(req, socket, head, async (ws) => {
            const onError = (err) => logger.warn({ err }, '[wsBridge] WebSocket error during sign-in');
            ws.on('error', onError);
            ws.pause();
            const admitted = await this.admit(ws, req);
            if (admitted && ws.readyState === WebSocket.OPEN) {
                onAdmitted(ws, req);
                ws.off('error', onError);
            }
            if (ws.keepEarly) {
                ws.off('message', ws.keepEarly);
                if (admitted) for (const data of ws.early) ws.emit('message', data, false);
                ws.early = null;
            }
            ws.resume();
        });
    }
}

function createWsBridge(server, deps) {
    const { prisma, JWT_SECRET, chatSocketService, groupChatSocketService } = deps;

    const authenticate = createSocketAuthMiddleware(JWT_SECRET, prisma);

    // Runs the Socket.IO sign-in checks on the client's token: signature, expiry,
    // deleted or banned account, and token version. Closes a refused client.
    async function admit(ws, req) {
        const token = await tokenOf(ws, req);
        let refusal;
        try {
            refusal = await new Promise((resolve, reject) => {
                authenticate({ handshake: { auth: { token }, headers: {} } }, resolve).catch(reject);
            });
            ws.token = token;
        } catch (err) {
            logger.error({ err }, '[wsBridge] Sign-in check failed');
            refusal = new Error('Authentication unavailable. Try again.');
        }
        if (!refusal) return true;

        if (!token) {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'error', payload: { message: 'No token provided' } }));
            ws.close(4001, 'Authentication required');
        } else if (refusal.message.startsWith('Authentication unavailable')) {
            // The token may be fine: 1013 means "try again later", not "sign in again".
            ws.close(1013, 'Authentication unavailable');
        } else {
            ws.close(4001, refusal.message.replace(/^Authentication failed: /, '').replace(/\.$/, ''));
        }
        return false;
    }

    const wss = new BridgeServer({ server, path: '/ws', maxPayload: 1024 * 1024 }, admit);

    // Track all connected raw-WS clients: userId → Set<WebSocket>
    const wsClients = new Map();

    // userId → what they sent in the present window
    const sent = new Map();

    /** Counts one message: 'ok', 'drop' (said once), 'quiet' or 'close'. */
    function countMessage(userId) {
        const now = Date.now();
        let entry = sent.get(userId);
        if (!entry || now - entry.since >= MESSAGE_LIMIT.windowMs) {
            // Windows that are over are forgotten here, so the map stays small.
            if (sent.size > 1000) for (const [id, e] of sent) if (now - e.since >= MESSAGE_LIMIT.windowMs) sent.delete(id);
            sent.set(userId, entry = { since: now, count: 0 });
        }
        entry.count += 1;
        if (entry.count <= MESSAGE_LIMIT.max) return 'ok';
        if (entry.count > MESSAGE_LIMIT.close) return 'close';
        return entry.count === MESSAGE_LIMIT.max + 1 ? 'drop' : 'quiet';
    }

    function getClients(userId) {
        return wsClients.get(String(userId)) || new Set();
    }

    function addClient(userId, ws) {
        const key = String(userId);
        if (!wsClients.has(key)) wsClients.set(key, new Set());
        wsClients.get(key).add(ws);
    }

    function removeClient(userId, ws) {
        const key = String(userId);
        const set = wsClients.get(key);
        if (set) {
            set.delete(ws);
            if (set.size === 0) wsClients.delete(key);
        }
    }

    // ── Send a typed event to a specific user's raw-WS clients ──
    function sendToUser(userId, type, payload) {
        const clients = getClients(userId);
        const msg = JSON.stringify({ type, payload });
        for (const ws of clients) {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(msg);
            }
        }
    }

    // ── Tell Socket.IO clients that someone came or went ──
    async function announcePresence(userId, event) {
        if (!deps.io?.sockets?.emit) return;
        await privacy.announcePresence(prisma, deps.io.sockets, Number(userId), event,
            { userId, lastSeenAt: new Date().toISOString() });
    }

    // ── Generate personal room hash (same algorithm as ChatSocketService) ──
    function generatePersonalRoomHash(u1, u2) {
        return crypto.createHash('sha256')
            .update([String(u1), String(u2)].sort().join('_'))
            .digest('hex').slice(0, 32);
    }

    // ── Get or create a personal conversation ──
    async function getOrCreatePersonalConversation(u1, u2) {
        let conv = await prisma.conversation.findFirst({
            where: {
                type: 'PERSONAL',
                participants: { every: { id: { in: [parseInt(u1), parseInt(u2)] } } }
            },
            include: { participants: true }
        });
        if (!conv) {
            conv = await prisma.conversation.create({
                data: {
                    type: 'PERSONAL',
                    participants: { connect: [{ id: parseInt(u1) }, { id: parseInt(u2) }] }
                },
                include: { participants: true }
            });
        }
        return conv;
    }

    wss.on('connection', (ws, req) => {
        // ── Identify the user from the token they signed in with ──
        // The live account checks already ran in admit().
        const token = ws.token ?? new URL(req.url, 'http://localhost').searchParams.get('token');
        ws.token = null;

        if (!token) {
            ws.send(JSON.stringify({ type: 'error', payload: { message: 'No token provided' } }));
            ws.close(4001, 'Authentication required');
            return;
        }

        let user;
        try {
            user = jwt.verify(token, JWT_SECRET);
            if (!user || !user.id) {
                ws.close(4001, 'Invalid token');
                return;
            }
        } catch (err) {
            ws.close(4001, err.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token');
            return;
        }

        const userId = String(user.id);
        ws.sid = user.sid ?? null; // which device this is (services/sessionHandle.js)
        addClient(userId, ws);

        logger.info({ userId }, '[wsBridge] Client connected');

        // ── Emit presence:online ──
        sendToUser(userId, 'presence:online', { userId, lastSeen: new Date().toISOString() });

        // Update DB presence
        prisma.user.update({
            where: { id: parseInt(userId) },
            data: { isOnline: true, lastSeenAt: new Date() }
        }).catch(() => {});

        // Broadcast to Socket.IO that this user is online (so Socket.IO clients see it too)
        // — only those who may see it.
        const announcedOnline = announcePresence(userId, 'user_online');

        // ── Message routing ──
        ws.on('message', async (raw) => {
            const turn = countMessage(userId);
            if (turn === 'close') return ws.close(1008, 'Too many messages');
            if (turn === 'drop') ws.send(JSON.stringify({ type: 'error', payload: { code: 'TOO_FAST', message: 'Too many messages. Wait a moment.' } }));
            if (turn !== 'ok') return;

            let event;
            try {
                event = JSON.parse(raw.toString());
            } catch {
                ws.send(JSON.stringify({ type: 'error', payload: { message: 'Invalid JSON' } }));
                return;
            }

            const { type, payload } = event || {};

            try {
                switch (type) {
                    // ── message:send → persist + broadcast ──
                    case 'message:send': {
                        const { conversationId, text, messageType, replyTo } = payload || {};
                        // This client calls the localId `tempId`.
                        const tempId = payload?.tempId ?? payload?.localId;
                        const sticker = carriesSticker(payload);
                        if (!conversationId || (!text && !sticker)) return;

                        const key = readLocalId(tempId);
                        if (!key.ok) {
                            ws.send(JSON.stringify({ type: 'error', payload: { ...LOCAL_ID_REFUSAL, tempId } }));
                            return;
                        }

                        // Resolve the conversation to find the other participant
                        const conv = await prisma.conversation.findUnique({
                            where: { id: conversationId },
                            include: { participants: true }
                        });
                        if (!conv) {
                            ws.send(JSON.stringify({ type: 'error', payload: { message: 'Conversation not found', tempId } }));
                            return;
                        }

                        // Verify sender is a participant
                        const isParticipant = conv.participants.some(p => p.id === parseInt(userId));
                        if (!isParticipant) {
                            ws.send(JSON.stringify({ type: 'error', payload: { message: 'Not a participant', tempId } }));
                            return;
                        }

                        // Only a personal chat takes stickers.
                        // Legacy personal conversations store the asset key in text.
                        if (sticker && (conv.type !== 'PERSONAL' || ordinaryType(messageType) !== 'STICKER'
                            || !knownSticker(text) || (payload.stickerAssetPath && payload.stickerAssetPath !== text))) {
                            ws.send(JSON.stringify({ type: 'error', payload: { ...STICKER_REFUSAL, tempId } }));
                            return;
                        }
                        if (!text) return;

                        // A person cannot send a money, ticket or system card
                        // (services/ordinaryChatMessage.js). Trade chats keep
                        // their own types, such as a payment proof.
                        const storedType = conv.type === 'TRADE'
                            ? (messageType || 'TEXT')
                            : ordinaryType(messageType);
                        if (!storedType) {
                            ws.send(JSON.stringify({ type: 'error', payload: { code: 'MESSAGE_TYPE_NOT_ALLOWED', message: 'This type of message cannot be sent.', tempId } }));
                            return;
                        }

                        // Tells the sender the message is stored. A repeated send
                        // gets the first message's answer and goes no further.
                        const acknowledge = (stored) => ws.send(JSON.stringify({
                            type: 'message:ack',
                            payload: {
                                localId: tempId,
                                id: stored.id,
                                conversationId,
                                createdAt: stored.createdAt,
                                status: 'sent'
                            }
                        }));
                        const once = {
                            scope: { conversationId, senderId: parseInt(userId) }, localId: key.localId,
                            include: { sender: { select: { id: true, username: true } } }
                        };
                        const sent = await findSent(prisma.message, once);
                        if (sent) {
                            acknowledge(sent);
                            return;
                        }

                        const other = conv.type === 'PERSONAL' && conv.participants.find(p => p.id !== parseInt(userId));
                        if (other && await userBlocks.isBlockedBetween(prisma, userId, other.id)) {
                            ws.send(JSON.stringify({
                                type: 'error',
                                payload: { code: userBlocks.REFUSAL.code, message: userBlocks.REFUSAL.message, tempId }
                            }));
                            return;
                        }

                        const { message, repeated } = await createOnce(prisma.message, {
                            ...once,
                            data: {
                                messageType: storedType,
                                content: text,
                                localId: crypto.randomUUID(), // the client's own takes its place
                                status: 'sent',
                                replyToId: replyTo || null,
                            }
                        });

                        // ACK the sender
                        acknowledge(message);
                        if (repeated) return;

                        // A business chat shows the business, not its staff.
                        if (conv.type !== 'BUSINESS') await addTeamBadges(prisma, [message.sender]);

                        // Build the message payload for the other participant(s)
                        const msgPayload = {
                            id: message.id,
                            localId: message.localId,
                            conversationId,
                            senderId: message.sender?.id || parseInt(userId),
                            senderName: message.sender?.username || 'Unknown',
                            senderTeamBadge: message.sender?.teamBadge || null,
                            text: message.content,
                            ...(sticker ? { stickerAssetPath: text, stickerIsAnimated: text.endsWith('.json') } : {}),
                            type: message.messageType,
                            status: 'sent',
                            createdAt: message.createdAt
                        };

                        if (conv.type === 'PERSONAL') {
                            // Send to the other participant via raw WS
                            const otherUser = conv.participants.find(p => p.id !== parseInt(userId));
                            if (otherUser) {
                                sendToUser(String(otherUser.id), 'message:new', msgPayload);
                                // Also emit via Socket.IO for web clients
                                const hash = generatePersonalRoomHash(userId, otherUser.id);
                                deps.io?.to(`personal_${hash}`).emit('new_personal_message', msgPayload);
                            }
                        } else if (conv.type === 'GROUP' || conv.type === 'TRADE') {
                            // Broadcast to all other participants via raw WS
                            for (const p of conv.participants) {
                                if (String(p.id) !== userId) {
                                    sendToUser(String(p.id), 'message:new', msgPayload);
                                }
                            }
                            // Also via Socket.IO
                            if (conv.type === 'GROUP') {
                                deps.io?.to(`group_${conv.id}`).emit('new_group_message', msgPayload);
                            }
                        }
                        break;
                    }

                    // ── message:read → mark messages as read ──
                    case 'message:read': {
                        const { conversationId, messageIds } = payload || {};
                        if (!conversationId || !Array.isArray(messageIds) || !messageIds.length) return;

                        // Only a participant marks a conversation's messages
                        // read, and only the messages others sent in it:
                        // anyone could flip any conversation's messages to
                        // read and send read receipts to their senders.
                        const readConv = await prisma.conversation.findUnique({
                            where: { id: conversationId },
                            include: { participants: { select: { id: true } } }
                        });
                        if (!readConv || !readConv.participants.some(p => p.id === parseInt(userId))) return;

                        // Update message statuses in DB
                        await prisma.message.updateMany({
                            where: { id: { in: messageIds }, conversationId, senderId: { not: parseInt(userId) } },
                            data: { status: 'read' }
                        });

                        // No receipt passes between two people in a block.
                        const others = readConv.participants.filter(p => p.id !== parseInt(userId));
                        const sender = readConv.type === 'PERSONAL' && others[0];
                        if (sender && !(await userBlocks.signalsAllowed(prisma, userId, sender.id))) return;
                        // Nor when either of two people hides read marks.
                        if (others.length === 1 && !(await privacy.readMarksShown(prisma, parseInt(userId), others[0].id))) return;

                        // Notify the original sender(s) that their messages
                        // were read (only messages in this conversation).
                        const messages = await prisma.message.findMany({
                            where: { id: { in: messageIds }, conversationId },
                            select: { id: true, senderId: true }
                        });

                        for (const msg of messages) {
                            if (String(msg.senderId) !== userId) {
                                sendToUser(String(msg.senderId), 'message:read', {
                                    id: msg.id,
                                    readerUserId: userId,
                                    conversationId,
                                    status: 'read'
                                });
                                // Also via Socket.IO
                                deps.io?.to(`user_${msg.senderId}`).emit('message_read', {
                                    id: msg.id, readerUserId: userId, context: 'personal', status: 'read'
                                });
                            }
                        }
                        break;
                    }

                    // ── typing:start / typing:stop ──
                    case 'typing:start':
                    case 'typing:stop': {
                        const { conversationId } = payload || {};
                        if (!conversationId) return;

                        const conv = await prisma.conversation.findUnique({
                            where: { id: conversationId },
                            include: { participants: true }
                        });
                        // Only a participant shows typing in a conversation;
                        // anyone could show "typing" in any conversation.
                        if (!conv || !conv.participants.some(p => p.id === parseInt(userId))) return;

                        const isTyping = type === 'typing:start';

                        if (conv.type === 'PERSONAL') {
                            const otherUser = conv.participants.find(p => p.id !== parseInt(userId));
                            if (otherUser && await userBlocks.signalsAllowed(prisma, userId, otherUser.id)) {
                                sendToUser(String(otherUser.id), isTyping ? 'typing:start' : 'typing:stop', {
                                    conversationId,
                                    userId,
                                    isTyping
                                });
                                // Also via Socket.IO
                                const hash = generatePersonalRoomHash(userId, otherUser.id);
                                deps.io?.to(`personal_${hash}`).emit('user_typing_personal', { userId, isTyping });
                            }
                        } else if (conv.type === 'GROUP') {
                            for (const p of conv.participants) {
                                if (String(p.id) !== userId) {
                                    sendToUser(String(p.id), isTyping ? 'typing:start' : 'typing:stop', {
                                        conversationId, userId, isTyping
                                    });
                                }
                            }
                            deps.io?.to(`group_${conv.id}`).emit('group_typing', {
                                userId, isTyping, groupId: conv.id
                            });
                        }
                        break;
                    }

                    // ── presence:heartbeat ──
                    case 'presence:heartbeat': {
                        prisma.user.update({
                            where: { id: parseInt(userId) },
                            data: { lastSeenAt: new Date() }
                        }).catch(() => {});
                        break;
                    }

                    default:
                        // Unknown event — silently ignore (forward-compatible)
                        break;
                }
            } catch (err) {
                logger.error({ err, type }, '[wsBridge] Error handling event');
                ws.send(JSON.stringify({ type: 'error', payload: { message: 'Server error', type } }));
            }
        });

        // ── On close: update presence ──
        ws.on('close', () => {
            removeClient(userId, ws);
            const remaining = getClients(userId);
            if (remaining.size === 0) {
                // No more raw-WS clients — check if Socket.IO clients are also gone
                const ioSockets = deps.io?.sockets?.adapter?.rooms?.get?.(`user_${userId}`);
                if (!ioSockets || ioSockets.size === 0) {
                    prisma.user.update({
                        where: { id: parseInt(userId) },
                        data: { isOnline: false, lastSeenAt: new Date() }
                    }).catch(() => {});
                    announcedOnline.then(() => announcePresence(userId, 'user_offline'));
                }
            }
            logger.info({ userId }, '[wsBridge] Client disconnected');
        });

        ws.on('error', (err) => {
            logger.error({ err, userId }, '[wsBridge] WebSocket error');
        });
    });

    logger.info('[wsBridge] Raw WebSocket bridge listening on /ws');

    // Ends this person's connections whose device `ends(sid)` picks.
    function closeUser(userId, ends) {
        for (const ws of [...getClients(userId)]) {
            if (ends(ws.sid ?? null)) ws.close(4001, 'Signed out');
        }
    }

    return { wss, sendToUser, wsClients, closeUser };
}

module.exports = { createWsBridge, MESSAGE_LIMIT };
