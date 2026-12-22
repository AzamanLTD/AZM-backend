// services/groupChatSocketService.js
// AZAMAN PREMIUM GROUP CHAT SOCKET SERVICE

const logger = require('../src/config/logger');
const crypto = require('crypto');
const { mutedUserIds } = require('./chatPreferenceService');
const { checkOrdinaryMessage } = require('./ordinaryChatMessage');
const { joinGroupRoom } = require('../src/sockets/groupRoom');

class GroupChatSocketService {
  constructor(io, prisma) {
    this.io = io;
    this.prisma = prisma;
  }

  registerHandlers(socket) {
    // Who is acting is the verified socket user, never a userId or senderId
    // in the payload. The user's own user_<id> room is joined on connect
    // (src/sockets/connectionHandler.js).
    const authedId = socket.user && socket.user.id;

    // ── JOIN GROUP ──────────────────────────────────────────────────────
    socket.on('join_group', async (data) => {
      try {
        const { groupId } = data || {};
        const userId = authedId;
        if (!groupId || !userId) return;
        const joined = await joinGroupRoom(socket, groupId, async () => Boolean(
          await this.prisma.groupMember.findFirst({
            where: { groupId, userId: parseInt(userId), removedAt: null }
          })
        ));
        if (!joined) return socket.emit('group_error', { reason: 'not_member' });
        socket.emit('group_joined', { groupId });
        // Notify others that this member is online
        socket.to(`group_${groupId}`).emit('group_member_online', {
          groupId, userId: parseInt(userId)
        });
      } catch (e) { socket.emit('group_error', { reason: 'server_error' }); }
    });

    // ── LEAVE GROUP ─────────────────────────────────────────────────────
    socket.on('leave_group', (data) => {
      const { groupId } = data || {};
      const userId = authedId;
      if (!groupId) return;
      // Only someone who was in the group's room announces leaving it.
      if (!socket.rooms || !socket.rooms.has(`group_${groupId}`)) return;
      socket.leave(`group_${groupId}`);
      socket.to(`group_${groupId}`).emit('group_member_offline', {
        groupId, userId: parseInt(userId)
      });
    });

    // ── SEND GROUP MESSAGE ───────────────────────────────────────────────
    socket.on('send_group_message', async (data) => {
      data = data || {};
      try {
        const { groupId, content, type, messageType, localId,
                replyToId, replyToText, replyToSenderName,
                mediaUrl, mediaType, mediaMimeType, mediaSize,
                mediaDuration, mediaWaveformPeaks, linkPreview,
                stickerAssetPath, stickerIsAnimated, disappearAfterSeconds } = data;
        const senderId = authedId;
        if (!groupId || !senderId) return;

        const checked = checkOrdinaryMessage({ type: type || messageType, content, mediaUrl, stickerAssetPath });
        if (!checked.ok) return socket.emit('message_error', { reason: checked.code, localId });

        const member = await this.prisma.groupMember.findFirst({
          where: { groupId, userId: parseInt(senderId), removedAt: null }
        });
        if (!member) return socket.emit('group_error', { reason: 'not_member' });

        const expiresAt = disappearAfterSeconds
          ? new Date(Date.now() + disappearAfterSeconds * 1000)
          : null;

        const message = await this.prisma.groupMessage.create({
          data: {
            groupId, senderId: parseInt(senderId),
            type: checked.type,
            content: content || '',
            localId: localId || crypto.randomUUID(),
            status: 'sent',
            replyToId: replyToId || null,
            replyToText: replyToText || null,
            replyToSenderName: replyToSenderName || null,
            mediaUrl: mediaUrl || null, mediaType: mediaType || null,
            mediaMimeType: mediaMimeType || null, mediaSize: mediaSize || null,
            mediaDuration: mediaDuration || null,
            mediaWaveformPeaks: mediaWaveformPeaks || null,
            linkPreview: linkPreview ? linkPreview : null,
            stickerAssetPath: stickerAssetPath || null,
            stickerIsAnimated: stickerIsAnimated === true ? true : null,
            disappearAfterSeconds: disappearAfterSeconds || null,
            expiresAt,
          },
          include: { sender: { select: { id: true, username: true, profilePictureUrl: true } } }
        });

        // Optimistic ACK to sender
        socket.emit('message_ack', {
          localId, id: message.id, status: 'sent', createdAt: message.createdAt
        });

        const payload = {
          id: message.id, localId: message.localId,
          groupId, senderId: parseInt(senderId),
          senderUsername: message.sender?.username,
          senderAvatar: message.sender?.profilePictureUrl,
          type: message.type, content: message.content,
          createdAt: message.createdAt, status: 'sent',
          replyToId, replyToText, replyToSenderName,
          mediaUrl, mediaType, mediaMimeType, mediaSize,
          mediaDuration, mediaWaveformPeaks, linkPreview,
          stickerAssetPath, stickerIsAnimated,
          disappearAfterSeconds: disappearAfterSeconds || null,
          expiresAt,
        };

        this.io.to(`group_${groupId}`).emit('new_group_message', payload);

        // Update GroupChat.updatedAt for hub sorting
        await this.prisma.groupChat.update({
          where: { id: groupId }, data: { updatedAt: new Date() }
        });

        // FCM for offline members
        const members = await this.prisma.groupMember.findMany({
          where: { groupId, removedAt: null, userId: { not: parseInt(senderId) } },
          include: { user: { select: { id: true, fcmToken: true } } }
        });
        const { sendPushNotification } = require('../utils/firebaseService');
        const offline = [];
        for (const m of members) {
          const onlineSockets = await this.io.in(`user_${m.userId}`).allSockets();
          if (onlineSockets.size === 0 && m.user.fcmToken) offline.push(m);
        }
        // No push to members who muted this group (2026-12-08): one lookup.
        const muted = await mutedUserIds(this.prisma, { groupId }, offline.map((m) => m.userId));
        for (const m of offline) {
          if (!muted.has(m.userId)) {
            await sendPushNotification(
              m.user.fcmToken,
              `Group message`,
              (content || '📎 Media').substring(0, 100),
              { type: 'GROUP_CHAT', groupId, route: `/group/${groupId}` }
            ).catch(() => {});
          }
        }
      } catch (e) {
        logger.error("SOCKET ERROR:", e); socket.emit('message_error', { reason: 'server_error', localId: data.localId });
      }
    });

    // ── GROUP TYPING ────────────────────────────────────────────────────
    socket.on('group_typing', (data) => {
      const { groupId, isTyping } = data || {};
      const userId = authedId;
      if (!groupId || !userId) return;
      // Typing goes only to a group whose room the sender joined (joining
      // checks membership).
      if (!socket.rooms || !socket.rooms.has(`group_${groupId}`)) return;
      socket.to(`group_${groupId}`).emit(
        isTyping ? 'group_typing_started' : 'group_typing_stopped',
        { groupId, userId: parseInt(userId) }
      );
    });

    // ── GROUP READ CURSOR ───────────────────────────────────────────────
    socket.on('group_mark_read', async (data) => {
      try {
        const { groupId, lastMessageId } = data;
        const userId = authedId;
        if (!groupId || !userId) return;
        // Only a member marks the group read and announces it.
        const member = await this.prisma.groupMember.findFirst({
          where: { groupId, userId: parseInt(userId), removedAt: null }
        });
        if (!member) return;
        await this.prisma.groupReadCursor.upsert({
          where: { groupId_userId: { groupId, userId: parseInt(userId) } },
          create: {
            groupId, userId: parseInt(userId),
            lastReadMsgId: lastMessageId, lastReadAt: new Date()
          },
          update: { lastReadMsgId: lastMessageId, lastReadAt: new Date() }
        });
        this.io.to(`group_${groupId}`).emit('group_read_cursor_updated', {
          groupId, userId: parseInt(userId),
          lastMessageId, readAt: new Date()
        });
      } catch (e) {}
    });

    // Only the service recording a real transaction can publish a payout.
    socket.on('susu_event_card', () => {
      socket.emit('message_error', { reason: 'MESSAGE_TYPE_NOT_ALLOWED' });
    });
  }
}

module.exports = GroupChatSocketService;
