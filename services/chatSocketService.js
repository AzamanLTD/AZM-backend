// services/chatSocketService.js
// AZAMAN PREMIUM CHAT — Telegram-Inspired Socket Service
// Preserves all existing event names. Adds new premium events.

const logger = require('../src/config/logger');
const crypto = require('crypto');
const { markGroupRead } = require('./groupReadCursorService');
const userBlocks = require('./userBlockService');
const privacy = require('./privacyChoices');
const { carriesSticker, checkOrdinaryMessage, STICKER_REFUSAL } = require('./ordinaryChatMessage');
const { LOCAL_ID_REFUSAL, readLocalId, findSent, createOnce } = require('./chat/sendOnce');
const { teamBadgesFor, addTeamBadges } = require('./teamBadgeService');
const { pushToUser } = require('./notificationChoices');

// The message mirror: copies of trade and personal chat messages. Only an
// admin holding messages.view joins it (src/sockets/connectionHandler.js).
// Operational events go to admin_ops_room instead.
const ADMIN_SPY_ROOM = 'admin_spy_room';

class ChatSocketService {
  constructor(io, prisma) {
    this.io = io;
    this.prisma = prisma;
    // Track typing state per room to debounce broadcasts
    this._typingState = new Map(); // roomKey -> { userId, timer }
  }

  generatePersonalRoomHash(u1, u2) {
    return crypto.createHash('sha256')
      .update([String(u1), String(u2)].sort().join('_'))
      .digest('hex').slice(0, 32);
  }

  // ── OPTIMISTIC ACK: immediately tell sender their message was stored ──
  _ackMessage(socket, localId, serverId, roomHash, createdAt) {
    socket.emit('message_ack', {
      localId,         // client UUID — used to swap optimistic bubble
      id: serverId,    // server UUID — authoritative ID from here on
      roomHash,
      createdAt,
      status: 'sent',  // single tick
    });
  }

  // ── DELIVERY RECEIPT: emit to sender when recipient is online ──────────
  async _emitDelivery(senderId, messageId, context) {
    this.io.to(`user_${senderId}`).emit('message_delivered', {
      id: messageId, context, status: 'delivered',
    });
  }

  // ── READ RECEIPT: update sender's bubble to double-blue-tick ───────────
  async _emitRead(senderId, messageId, readerUserId, context) {
    this.io.to(`user_${senderId}`).emit('message_read', {
      id: messageId, readerUserId, context, status: 'read',
    });
  }

  emitToRoomAndSpy(room, event, payload) {
    this.io.to(room).emit(event, payload);
    this.io.to(ADMIN_SPY_ROOM).emit(event, { room, ...payload });
  }

  async getOrCreatePersonalConversation(u1, u2) {
    const hash = this.generatePersonalRoomHash(u1, u2);
    let conv = await this.prisma.conversation.findFirst({
      where: {
        type: 'PERSONAL',
        participants: { every: { id: { in: [parseInt(u1), parseInt(u2)] } } }
      },
      include: { participants: true }
    });
    if (!conv) {
      // An existing chat still opens; a new one needs both people willing.
      await userBlocks.assertCanContact(this.prisma, u1, u2);
      conv = await this.prisma.conversation.create({
        data: {
          type: 'PERSONAL',
          participants: { connect: [{ id: parseInt(u1) }, { id: parseInt(u2) }] }
        },
        include: { participants: true }
      });
    }
    return { conversation: conv, roomHash: hash };
  }

  async getOrCreateTradeConversation(tradeId) {
    let conv = await this.prisma.conversation.findUnique({
      where: { tradeId: String(tradeId) }, include: { participants: true }
    });
    if (!conv) {
      const trade = await this.prisma.trade.findUnique({
        where: { id: parseInt(tradeId) }, select: { userId: true, vendorId: true }
      });
      if (!trade) return null;
      conv = await this.prisma.conversation.create({
        data: {
          type: 'TRADE', tradeId: String(tradeId),
          participants: { connect: [{ id: trade.userId }, { id: trade.vendorId }] }
        },
        include: { participants: true }
      });
    }
    return conv;
  }

  registerHandlers(socket) {
    // Who is acting is the verified socket user, never a userId or senderId
    // in the payload: a payload id let any user join another user's rooms,
    // send as them and mark their messages read. The user's own user_<id>
    // room is joined on connect (src/sockets/connectionHandler.js).
    const authedId = socket.user && socket.user.id;

    // ── JOIN TRADE CHAT ─────────────────────────────────────────────────
    socket.on('join_trade_chat', async (data) => {
      try {
        const { tradeId } = data || {};
        const userId = authedId;
        if (!tradeId || !userId) return;
        const cleanId = String(tradeId).replace(/^#/, '');
        const trade = await this.prisma.trade.findUnique({ where: { id: parseInt(cleanId) } });
        if (!trade) return socket.emit('chat_error', { reason: 'trade_not_found' });
        const isP = trade.userId === userId || trade.vendorId === userId;
        if (!isP) return socket.emit('chat_error', { reason: 'not_participant' });
        socket.join(`trade_${cleanId}`);
        await this.getOrCreateTradeConversation(cleanId);
      } catch (e) { socket.emit('chat_error', { reason: 'server_error' }); }
    });

    // ── JOIN PERSONAL CHAT ──────────────────────────────────────────────
    socket.on('join_personal_chat', async (data) => {
      try {
        const { otherUserId } = data || {};
        const userId = authedId;
        if (!userId || !otherUserId) return;
        const { conversation, roomHash } =
          await this.getOrCreatePersonalConversation(userId, otherUserId);
        socket.join(`personal_${roomHash}`);
        const badges = await teamBadgesFor(this.prisma, conversation.participants.map(p => p.id));
        socket.emit('personal_chat_joined', {
          conversationId: conversation.id, roomHash,
          participants: conversation.participants.map(p => ({ id: p.id, username: p.username, teamBadge: badges.get(p.id) || null })),
        });
      } catch (e) {
        socket.emit('chat_error', userBlocks.isCannotContact(e) ? userBlocks.socketRefusal() : { reason: 'server_error' });
      }
    });

    // ── SEND TRADE MESSAGE (premium) ────────────────────────────────────
    // localId ensures optimistic dedup: if socket echo arrives before HTTP,
    // the client matches on localId and skips the duplicate render.
    socket.on('send_trade_message', async (data) => {
      try {
        const { content, tradeId, messageType, localId,
                replyToId, replyToText, replyToSenderName, disappearAfterSeconds,
                mediaUrl, mediaType, mediaMimeType, mediaSize,
                mediaDuration, mediaWaveformPeaks } = data;
        const senderId = authedId;
        if (!senderId || !tradeId) return;
        const key = readLocalId(localId);
        if (!key.ok) return socket.emit('message_error', { reason: LOCAL_ID_REFUSAL.code, localId });
        // Before the content check: a sticker has no text, and its sender
        // must hear that it was not sent.
        if (carriesSticker(data)) {
          return socket.emit('message_error', { reason: STICKER_REFUSAL.code, localId });
        }
        // Same allow list as friend and group sends: a client may not name a
        // money or system card type, and a photo or voice note needs no text.
        // This used to return silently on an empty caption, so every media
        // send in a trade chat vanished with no error.
        const checked = checkOrdinaryMessage({ type: messageType, content, mediaUrl });
        if (!checked.ok) return socket.emit('message_error', { reason: checked.code, localId });
        const cleanId = String(tradeId).replace(/^#/, '');
        // Only the trade's buyer or vendor writes in its chat.
        const trade = await this.prisma.trade.findUnique({
          where: { id: parseInt(cleanId) }, select: { userId: true, vendorId: true }
        });
        if (!trade) return socket.emit('chat_error', { reason: 'trade_not_found', localId });
        if (trade.userId !== senderId && trade.vendorId !== senderId) {
          return socket.emit('chat_error', { reason: 'not_participant', localId });
        }
        const conversation = await this.getOrCreateTradeConversation(cleanId);
        if (!conversation) return socket.emit('chat_error', { reason: 'trade_not_found', localId });

        // Read from the stored row, so a repeated send is answered with the
        // first message in the same shape.
        const payloadOf = (stored) => ({
          id: stored.id, localId: stored.localId,
          conversationId: conversation.id, tradeId: cleanId,
          sender: stored.sender, senderId: stored.sender?.id,
          messageType: stored.messageType, content: stored.content,
          text: stored.content, createdAt: stored.createdAt,
          mediaUrl: stored.mediaUrl, mediaType: stored.mediaType,
          mediaMimeType: stored.mediaMimeType, mediaSize: stored.mediaSize,
          mediaDuration: stored.mediaDuration, mediaWaveformPeaks: stored.mediaWaveformPeaks,
          status: 'sent', replyToId: stored.replyToId, replyToText: stored.replyToText,
          replyToSenderName: stored.replyToSenderName,
          disappearAfterSeconds: stored.disappearAfterSeconds,
          expiresAt: stored.expiresAt,
        });
        const acknowledge = (stored) =>
          this._ackMessage(socket, localId, stored.id, `trade_${cleanId}`, stored.createdAt);
        // A repeat is answered on the connection that sent it, nowhere else.
        const answerRepeat = async (stored) => {
          acknowledge(stored);
          if (stored.deletedAt) return;
          await addTeamBadges(this.prisma, [stored.sender]);
          socket.emit('new_trade_message', payloadOf(stored));
        };

        const once = {
          scope: { conversationId: conversation.id, senderId: parseInt(senderId) }, localId: key.localId,
          include: { sender: { select: { id: true, username: true, displayName: true } } }
        };
        const sent = await findSent(this.prisma.message, once);
        if (sent) return await answerRepeat(sent);

        const expiresAt = disappearAfterSeconds
          ? new Date(Date.now() + disappearAfterSeconds * 1000)
          : null;

        const { message, repeated } = await createOnce(this.prisma.message, {
          ...once,
          data: {
            messageType: checked.type,
            content: content || '',
            mediaUrl: mediaUrl || null, mediaType: mediaType || null,
            mediaMimeType: mediaMimeType || null,
            mediaSize: Number.isInteger(mediaSize) ? mediaSize : null,
            mediaDuration: Number.isInteger(mediaDuration) ? mediaDuration : null,
            mediaWaveformPeaks: Array.isArray(mediaWaveformPeaks) ? mediaWaveformPeaks : null,
            localId: crypto.randomUUID(), // the client's own takes its place
            status: 'sent',
            replyToId: replyToId || null,
            replyToText: replyToText || null,
            replyToSenderName: replyToSenderName || null,
            disappearAfterSeconds: disappearAfterSeconds || null,
            expiresAt,
          }
        });
        if (repeated) return await answerRepeat(message);

        // ① Optimistic ACK — sender bubble transitions sending→sent
        acknowledge(message);

        // ② Broadcast to room
        await addTeamBadges(this.prisma, [message.sender]);
        this.emitToRoomAndSpy(`trade_${cleanId}`, 'new_trade_message', payloadOf(message));

        // ③ Delivery receipt for recipient
        if (trade) {
          const recipientId = trade.userId === parseInt(senderId) ? trade.vendorId : trade.userId;
          const recipientSockets = await this.io.in(`user_${recipientId}`).allSockets();
          if (recipientSockets.size > 0) {
            // Recipient is online — emit delivered immediately
            await this._emitDelivery(parseInt(senderId), message.id, 'trade');
          } else {
            // Offline — FCM push
            await this._sendFcmIfOffline(recipientId, {
              title: `Trade #${cleanId}`,
              body: (content && content.trim()) ? content.substring(0, 100) : 'Sent an attachment',
              data: { type: 'TRADE_CHAT', tradeId: cleanId, route: `/trade/${cleanId}` }
            });
          }
        }
      } catch (e) {
        socket.emit('message_error', { reason: 'server_error', localId: data.localId });
      }
    });

    // ── SEND PERSONAL MESSAGE ──────────────────────────────────────────
    // There is no send_personal_message handler. It let any user message
    // any user id with no friendship or block check and no rate limit,
    // with a push and an admin-room copy, and no client sends it: the app
    // sends personal messages through the REST routes, which check both.

    // ── MARK MESSAGES AS READ (multi-context) ──────────────────────────
    // emit: mark_messages_read { context, contextId, userId, upToMessageId }
    // Broadcasts message_read to sender(s) so their bubbles go blue-tick.
    socket.on('mark_messages_read', async (data) => {
      try {
        const { context, contextId, upToMessageId } = data;
        const userId = authedId;
        if (!context || !contextId || !userId) return;
        const readerIdInt = parseInt(userId);

        if (context === 'friend') {
          // Only a member of the friendship may mark it read or send its
          // read event; a stranger naming any friendship id gets nothing.
          const friendship = await this.prisma.friendship.findUnique({
            where: { id: contextId }, select: { requesterId: true, addresseeId: true }
          });
          if (!friendship || (friendship.requesterId !== readerIdInt && friendship.addresseeId !== readerIdInt)) return;
          // Mark all unread DirectMessages in this friendship as read
          const updated = await this.prisma.directMessage.updateMany({
            where: {
              friendshipId: contextId,
              receiverId: readerIdInt,
              isRead: false,
            },
            data: { isRead: true, status: 'read' }
          });
          const senderId = friendship.requesterId === readerIdInt
            ? friendship.addresseeId : friendship.requesterId;
          if (!(await userBlocks.signalsAllowed(this.prisma, readerIdInt, senderId))) return;
          if (!(await privacy.readMarksShown(this.prisma, readerIdInt, senderId))) return;
          this.io.to(`user_${senderId}`).emit('messages_read', {
            context, contextId, readerUserId: readerIdInt, status: 'read'
          });
        } else if (context === 'group') {
          // Checks membership and the message, and tells the group.
          await markGroupRead({
            prisma: this.prisma, io: this.io,
            groupId: contextId, userId: readerIdInt, messageId: upToMessageId
          });
        } else if (context === 'trade') {
          // Only the trade's buyer or vendor marks its chat read: anyone
          // could flip another trade's messages to read.
          const conv = await this.prisma.conversation.findFirst({
            where: { tradeId: String(contextId) }, include: { participants: { select: { id: true } } }
          });
          if (!conv || !conv.participants.some(p => p.id === readerIdInt)) return;
          await this.prisma.message.updateMany({
            where: { conversationId: conv.id, senderId: { not: readerIdInt }, status: { not: 'read' } },
            data: { status: 'read' }
          });
          if (conv) {
            const sender = conv.participants.find(p => p.id !== readerIdInt);
            if (sender && await privacy.readMarksShown(this.prisma, readerIdInt, sender.id)) {
              this.io.to(`user_${sender.id}`).emit('messages_read', {
                context, contextId, readerUserId: readerIdInt, status: 'read'
              });
            }
          }
        }
      } catch (e) { logger.error({ err: e }, 'mark_messages_read'); }
    });

    // ── REACT TO MESSAGE ────────────────────────────────────────────────
    // emit: react_to_message { messageId, emoji, userId, context }
    // context: 'friend' | 'trade' | 'group' | 'ticket'
    socket.on('react_to_message', async (data) => {
      try {
        const { messageId, emoji, context, contextId } = data;
        const userId = authedId;
        if (!messageId || !emoji || !userId) return;
        const ALLOWED_EMOJIS = ['👍','❤️','😂','😮','😢','🙏','🔥','✅'];
        if (!ALLOWED_EMOJIS.includes(emoji)) return;
        const numUserId = parseInt(userId);

        // Determine model based on context
        let updatedReactions;
        if (context === 'friend') {
          const msg = await this.prisma.directMessage.findUnique({ where: { id: messageId } });
          // Only the two people in the chat react, and the update goes to
          // the message's own chat room, never one the client names.
          if (!msg || (msg.senderId !== numUserId && msg.receiverId !== numUserId)) return;
          if (await userBlocks.isBlockedBetween(this.prisma, msg.senderId, msg.receiverId)) {
            return socket.emit('message_error', userBlocks.socketRefusal({ messageId }));
          }
          const reactions = msg.reactions || {};
          const list = reactions[emoji] || [];
          // Toggle: add if absent, remove if present
          if (list.includes(numUserId)) {
            reactions[emoji] = list.filter(id => id !== numUserId);
            if (reactions[emoji].length === 0) delete reactions[emoji];
          } else {
            reactions[emoji] = [...list, numUserId];
          }
          await this.prisma.directMessage.update({
            where: { id: messageId }, data: { reactions }
          });
          updatedReactions = reactions;
          this.io.to(`friend_chat_${msg.friendshipId}`).emit('reaction_updated', {
            messageId, reactions: updatedReactions, context
          });
        } else if (context === 'group') {
          const msg = await this.prisma.groupMessage.findUnique({ where: { id: messageId } });
          if (!msg || msg.deletedAt) return;
          const member = await this.prisma.groupMember.findFirst({
            where: { groupId: msg.groupId, userId: numUserId, removedAt: null }
          });
          if (!member) return;
          const reactions = msg.reactions || {};
          const list = reactions[emoji] || [];
          if (list.includes(numUserId)) {
            reactions[emoji] = list.filter(id => id !== numUserId);
            if (reactions[emoji].length === 0) delete reactions[emoji];
          } else {
            reactions[emoji] = [...list, numUserId];
          }
          await this.prisma.groupMessage.update({
            where: { id: messageId }, data: { reactions }
          });
          updatedReactions = reactions;
          this.io.to(`group_${msg.groupId}`).emit('reaction_updated', {
            messageId, reactions: updatedReactions, context
          });
        } else if (context === 'trade') {
          const msg = await this.prisma.message.findUnique({ where: { id: messageId } });
          if (!msg) return;
          const conv = await this.prisma.conversation.findUnique({
            where: { id: msg.conversationId }, include: { participants: { select: { id: true } } }
          });
          if (!conv || !conv.participants.some(p => p.id === numUserId)) return;
          const reactions = msg.reactions || {};
          const list = reactions[emoji] || [];
          if (list.includes(numUserId)) {
            reactions[emoji] = list.filter(id => id !== numUserId);
            if (reactions[emoji].length === 0) delete reactions[emoji];
          } else {
            reactions[emoji] = [...list, numUserId];
          }
          await this.prisma.message.update({
            where: { id: messageId }, data: { reactions }
          });
          updatedReactions = reactions;
          this.io.to(`trade_${msg.tradeId || conv.tradeId}`).emit('reaction_updated', {
            messageId, reactions: updatedReactions, context
          });
        }
      } catch (e) { logger.error({ err: e }, 'react_to_message'); }
    });

    // ── EDIT MESSAGE ────────────────────────────────────────────────────
    // emit: edit_message { messageId, newContent, userId, context, contextId }
    socket.on('edit_message', async (data) => {
      try {
        const { messageId, newContent, context, contextId } = data;
        const userId = authedId;
        if (!messageId || !newContent || !userId) return;
        if (typeof newContent !== 'string' || !newContent.trim()) return;

        if (context === 'friend') {
          const msg = await this.prisma.directMessage.findUnique({ where: { id: messageId } });
          if (!msg || msg.senderId !== parseInt(userId)) return;
          // Only allow editing within 15 minutes
          const age = Date.now() - new Date(msg.createdAt).getTime();
          if (age > 15 * 60 * 1000) {
            return socket.emit('edit_error', { reason: 'too_old', messageId });
          }
          if (await userBlocks.isBlockedBetween(this.prisma, msg.senderId, msg.receiverId)) {
            return socket.emit('edit_error', userBlocks.socketRefusal({ messageId }));
          }
          await this.prisma.directMessage.update({
            where: { id: messageId },
            data: { content: newContent.trim(), editedAt: new Date(), editedContent: msg.content }
          });
          this.io.to(`friend_chat_${msg.friendshipId}`).emit('message_edited', {
            messageId, newContent: newContent.trim(), editedAt: new Date(), context
          });
        } else if (context === 'group') {
          const msg = await this.prisma.groupMessage.findUnique({ where: { id: messageId } });
          if (!msg || msg.deletedAt || msg.senderId !== parseInt(userId)) return;
          // Someone who left or was removed no longer writes in the group,
          // through an old message either.
          const member = await this.prisma.groupMember.findFirst({
            where: { groupId: msg.groupId, userId: parseInt(userId), removedAt: null }
          });
          if (!member) return socket.emit('edit_error', { reason: 'not_member', messageId });
          const age = Date.now() - new Date(msg.createdAt).getTime();
          if (age > 15 * 60 * 1000) {
            return socket.emit('edit_error', { reason: 'too_old', messageId });
          }
          await this.prisma.groupMessage.update({
            where: { id: messageId },
            data: { content: newContent.trim(), editedAt: new Date(), editedContent: msg.content }
          });
          this.io.to(`group_${msg.groupId}`).emit('message_edited', {
            messageId, newContent: newContent.trim(), editedAt: new Date(), context
          });
        }
      } catch (e) { logger.error({ err: e }, 'edit_message'); }
    });

    // ── DELETE MESSAGE (soft) ───────────────────────────────────────────
    // emit: delete_message { messageId, userId, context, contextId }
    // Soft delete: sets deletedAt, content becomes 'This message was deleted'
    socket.on('delete_message', async (data) => {
      try {
        const { messageId, context, contextId } = data;
        const userId = authedId;
        if (!messageId || !userId) return;
        const now = new Date();

        if (context === 'friend') {
          const msg = await this.prisma.directMessage.findUnique({ where: { id: messageId } });
          if (!msg || msg.senderId !== parseInt(userId)) return;
          await this.prisma.directMessage.update({
            where: { id: messageId }, data: { deletedAt: now }
          });
          this.io.to(`friend_chat_${msg.friendshipId}`).emit('message_deleted', {
            messageId, deletedAt: now, context
          });
        } else if (context === 'group') {
          const msg = await this.prisma.groupMessage.findUnique({ where: { id: messageId } });
          if (!msg) return;
          // Group admins can delete any message; members only their own.
          // Admin rights are checked in the message's own group: they were
          // checked in the group the client named (contextId), so an admin
          // of any group could delete messages in every other group.
          const member = await this.prisma.groupMember.findFirst({
            where: { groupId: msg.groupId, userId: parseInt(userId), removedAt: null }
          });
          const canDelete = member && (msg.senderId === parseInt(userId) || member.role === 'ADMIN');
          if (!canDelete) return;
          await this.prisma.groupMessage.update({
            where: { id: messageId }, data: { deletedAt: now }
          });
          this.io.to(`group_${msg.groupId}`).emit('message_deleted', {
            messageId, deletedAt: now, context
          });
        } else if (context === 'trade') {
          // Only admin can delete trade messages (no self-delete in escrow chats)
          return socket.emit('delete_error', { reason: 'not_allowed_in_trade', messageId });
        }
      } catch (e) { logger.error({ err: e }, 'delete_message'); }
    });

    // ── TYPING INDICATORS (debounced) ───────────────────────────────────
    socket.on('typing', async (data) => {
      const { context, contextId, isTyping } = data || {};
      const userId = authedId;
      if (!userId || !context || !contextId) return;

      let room;
      if (context === 'friend') room = `friend_chat_${contextId}`;
      else if (context === 'trade') room = `trade_${contextId}`;
      else if (context === 'group') room = `group_${contextId}`;
      else if (context === 'ticket') room = `ticket_${contextId}`;
      else return;
      // Typing goes only to a chat the sender is in (joining a chat room is
      // checked); anyone could otherwise show "typing" in any chat.
      if (!socket.rooms || !socket.rooms.has(room)) return;
      if ((context === 'friend' || context === 'ticket')
        && !(await userBlocks.chatSignalsAllowed(this.prisma, context, contextId))) return;

      const key = `${room}:${userId}`;
      // Debounce: clear existing timer, set new 4s auto-stop
      const existing = this._typingState.get(key);
      if (existing?.timer) clearTimeout(existing.timer);

      if (isTyping) {
        const timer = setTimeout(() => {
          socket.to(room).emit('typing_stopped', { userId, context, contextId });
          this._typingState.delete(key);
        }, 4000);
        this._typingState.set(key, { userId, timer });
        socket.to(room).emit('typing_started', { userId, context, contextId });
      } else {
        this._typingState.delete(key);
        socket.to(room).emit('typing_stopped', { userId, context, contextId });
      }
    });

    // Keep backward-compat aliases
    socket.on('typing_personal', async (data) => {
      const { otherUserId, isTyping } = data || {};
      const userId = authedId;
      if (!userId || !otherUserId) return;
      const hash = this.generatePersonalRoomHash(userId, otherUserId);
      if (!socket.rooms || !socket.rooms.has(`personal_${hash}`)) return;
      if (!(await userBlocks.signalsAllowed(this.prisma, userId, otherUserId))) return;
      socket.to(`personal_${hash}`).emit('user_typing_personal', { userId, isTyping });
    });
    socket.on('typing_trade', (data) => {
      const { tradeId, isTyping } = data || {};
      const userId = authedId;
      if (!tradeId || !userId) return;
      const cleanId = String(tradeId).replace(/^#/, '');
      if (!socket.rooms || !socket.rooms.has(`trade_${cleanId}`)) return;
      socket.to(`trade_${cleanId}`).emit('user_typing_trade', { userId, isTyping });
    });

    // ── ADMIN SPY ───────────────────────────────────────────────────────
    // join_admin_spy is answered only by src/sockets/connectionHandler.js,
    // which checks the verified ADMIN role.

    // ── SEND CRYPTO TRANSFER (preserved) ───────────────────────────────
    socket.on('send_crypto_transfer', async (data) => {
      try {
        const { receiverId, amountUsdc, conversationId } = data;
        const senderId = authedId;
        if (!senderId || !receiverId || !amountUsdc) return;
        if (await userBlocks.isBlockedBetween(this.prisma, senderId, receiverId)) {
          return socket.emit('chat_error', userBlocks.socketRefusal({ conversationId }));
        }
        this.io.to(`user_${senderId}`).emit('transfer_pending', { conversationId, amountUsdc });
        this.io.to(`user_${receiverId}`).emit('transfer_incoming',
          { conversationId, amountUsdc, fromUserId: senderId });
      } catch (e) {}
    });
  }

  // ── INTERNAL FCM HELPER ───────────────────────────────────────────────
  async _sendFcmIfOffline(userId, { title, body, data }) {
    try {
      await pushToUser(this.prisma, userId, { title, body, data });
    } catch (e) { /* non-fatal */ }
  }
}

module.exports = ChatSocketService;
