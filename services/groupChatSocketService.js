// services/groupChatSocketService.js
// AZAMAN PREMIUM GROUP CHAT SOCKET SERVICE

const { readMediaDimensions, withMediaDimensions } = require('./chat/mediaDimensions');
const logger = require('../src/config/logger');
const crypto = require('crypto');
const { mutedUserIds } = require('./chatPreferenceService');
const { checkOrdinaryMessage } = require('./ordinaryChatMessage');
const { joinGroupRoom } = require('../src/sockets/groupRoom');
const { markGroupRead } = require('./groupReadCursorService');
const { LOCAL_ID_REFUSAL, readLocalId, findSent, createOnce } = require('./chat/sendOnce');
const { addTeamBadges } = require('./teamBadgeService');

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
                mediaDuration, mediaWaveformPeaks, linkPreview, mediaWidth, mediaHeight,
                stickerAssetPath, stickerIsAnimated, disappearAfterSeconds } = data;
        const senderId = authedId;
        if (!groupId || !senderId) return;

        const key = readLocalId(localId);
        if (!key.ok) return socket.emit('message_error', { reason: LOCAL_ID_REFUSAL.code, localId });

        const checked = checkOrdinaryMessage({ type: type || messageType, content, mediaUrl, stickerAssetPath });
        if (!checked.ok) return socket.emit('message_error', { reason: checked.code, localId });

        const member = await this.prisma.groupMember.findFirst({
          where: { groupId, userId: parseInt(senderId), removedAt: null }
        });
        if (!member) return socket.emit('group_error', { reason: 'not_member', localId });

        // Read from the stored row, so a repeated send is answered with the
        // first message in the same shape.
        const payloadOf = (stored) => ({
          id: stored.id, localId: stored.localId,
          groupId, senderId: parseInt(senderId),
          senderUsername: stored.sender?.username,
          senderAvatar: stored.sender?.profilePictureUrl,
          senderTeamBadge: stored.sender?.teamBadge ?? null,
          type: stored.type, content: stored.content,
          createdAt: stored.createdAt, status: 'sent',
          replyToId: stored.replyToId, replyToText: stored.replyToText,
          replyToSenderName: stored.replyToSenderName,
          mediaUrl: stored.mediaUrl, mediaType: stored.mediaType,
          mediaMimeType: stored.mediaMimeType, mediaSize: stored.mediaSize,
          mediaDuration: stored.mediaDuration,
          mediaWaveformPeaks: stored.mediaWaveformPeaks, linkPreview: stored.linkPreview,
          mediaWidth: stored.metadata?.media?.width ?? null,
          mediaHeight: stored.metadata?.media?.height ?? null,
          stickerAssetPath: stored.stickerAssetPath, stickerIsAnimated: stored.stickerIsAnimated,
          disappearAfterSeconds: stored.disappearAfterSeconds,
          expiresAt: stored.expiresAt,
        });
        const acknowledge = (stored) => socket.emit('message_ack', {
          localId, id: stored.id, status: 'sent', createdAt: stored.createdAt
        });
        // A repeat is answered on the connection that sent it, nowhere else.
        const answerRepeat = async (stored) => {
          acknowledge(stored);
          if (stored.deletedAt) return;
          await addTeamBadges(this.prisma, [stored.sender]);
          socket.emit('new_group_message', payloadOf(stored));
        };

        const once = {
          scope: { groupId, senderId: parseInt(senderId) }, localId: key.localId,
          include: { sender: { select: { id: true, username: true, profilePictureUrl: true } } }
        };
        const sent = await findSent(this.prisma.groupMessage, once);
        if (sent) return await answerRepeat(sent);

        const expiresAt = disappearAfterSeconds
          ? new Date(Date.now() + disappearAfterSeconds * 1000)
          : null;

        const mediaDims = readMediaDimensions(mediaWidth, mediaHeight);
        const { message, repeated } = await createOnce(this.prisma.groupMessage, {
          ...once,
          data: {
            type: checked.type,
            content: content || '',
            localId: crypto.randomUUID(), // the client's own takes its place
            status: 'sent',
            replyToId: replyToId || null,
            replyToText: replyToText || null,
            replyToSenderName: replyToSenderName || null,
            mediaUrl: mediaUrl || null, mediaType: mediaType || null,
            mediaMimeType: mediaMimeType || null, mediaSize: mediaSize || null,
            mediaDuration: mediaDuration || null,
            mediaWaveformPeaks: mediaWaveformPeaks || null,
            linkPreview: linkPreview ? linkPreview : null,
            ...(mediaDims ? { metadata: withMediaDimensions(null, mediaDims) } : {}),
            stickerAssetPath: stickerAssetPath || null,
            stickerIsAnimated: stickerIsAnimated === true ? true : null,
            disappearAfterSeconds: disappearAfterSeconds || null,
            expiresAt,
          }
        });
        if (repeated) return await answerRepeat(message);

        // Optimistic ACK to sender
        acknowledge(message);

        await addTeamBadges(this.prisma, [message.sender]);
        this.io.to(`group_${groupId}`).emit('new_group_message', payloadOf(message));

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
        const { groupId, lastMessageId } = data || {};
        const userId = authedId;
        if (!groupId || !userId) return;
        // Checks membership and the message, and tells the group.
        await markGroupRead({
          prisma: this.prisma, io: this.io,
          groupId, userId: parseInt(userId), messageId: lastMessageId
        });
      } catch (e) { logger.error({ err: e }, 'group_mark_read'); }
    });

    // Only the service recording a real transaction can publish a payout.
    socket.on('susu_event_card', () => {
      socket.emit('message_error', { reason: 'MESSAGE_TYPE_NOT_ALLOWED' });
    });
  }
}

module.exports = GroupChatSocketService;
