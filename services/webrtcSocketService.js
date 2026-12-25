// services/webrtcSocketService.js
// =============================================================================
// AZAMAN — WebRTC Socket Signaling Service
//
// Handles all WebRTC signaling events relayed via Socket.IO:
//   - call_initiate: caller → callee (ringing notification)
//   - call_offer: SDP offer from caller → callee
//   - call_answer: SDP answer from callee → caller
//   - call_reject: callee declines → caller
//   - call_ice_candidate: ICE candidate exchange (both directions)
//   - call_end: either party terminates the call
//   - call_busy: callee is already in a call
//
// Architecture:
//   Signaling flows through Socket.IO rooms (user_{id}).
//   Media flows P2P via WebRTC (STUN/TURN fallback).
//   All calls are logged to CallLog for history + dispute evidence.
//
// Reference: WhatsApp (relay signaling via own servers, P2P media),
//            Telegram (E2E calls with relay fallback)
// =============================================================================

const logger = require('../src/config/logger');
const userBlocks = require('./userBlockService');
const { areFriends } = require('./identity/knownPerson');

class WebRTCSocketService {
  constructor(io, prisma) {
    this.io = io;
    this.prisma = prisma;

    // Track active calls: Map<callId, { callerId, calleeId, type, status, startedAt }>
    this.activeCalls = new Map();

    // Track users currently in a call: Map<userId, callId>
    this.userCallMap = new Map();
  }

  /**
   * Register all WebRTC socket event handlers on a connected socket.
   */
  register(socket, userId) {
    // ── 1. CALL INITIATE — caller starts a call ──────────────────────────
    socket.on('webrtc_call_initiate', async (data) => {
      try {
        const { type } = data || {};
        const calleeId = Number(data?.calleeId);
        if (!Number.isInteger(calleeId) || calleeId <= 0 || calleeId === userId || typeof type !== 'string') return;

        // Before the busy check, which would say what the other person is doing.
        if (await userBlocks.isBlockedBetween(this.prisma, userId, calleeId)) {
          socket.emit('webrtc_call_error', userBlocks.socketRefusal());
          return;
        }
        // Only friends ring each other. The same words as a block, so that
        // neither says which it was.
        if (!(await areFriends(this.prisma, userId, calleeId))) {
          socket.emit('webrtc_call_error', userBlocks.socketRefusal());
          return;
        }

        // Check if caller is already in a call
        if (this.userCallMap.has(userId)) {
          socket.emit('webrtc_call_error', { message: 'You are already in a call' });
          return;
        }

        // Check if callee is in a call
        if (this.userCallMap.has(parseInt(calleeId))) {
          socket.emit('webrtc_call_busy', { calleeId: parseInt(calleeId) });
          return;
        }

        // Create CallLog record
        const callLog = await this.prisma.callLog.create({
          data: {
            callerId: userId,
            calleeId: parseInt(calleeId),
            type: type.toUpperCase() === 'VIDEO' ? 'VIDEO' : 'VOICE',
            status: 'RINGING',
          },
        });

        const callId = callLog.id;
        this.activeCalls.set(callId, {
          callerId: userId,
          calleeId: parseInt(calleeId),
          type,
          status: 'RINGING',
          startedAt: null,
        });
        this.userCallMap.set(userId, callId);
        this.userCallMap.set(parseInt(calleeId), callId);

        // Fetch caller info for the callee's incoming call UI
        const caller = await this.prisma.user.findUnique({
          where: { id: userId },
          select: { id: true, username: true, displayName: true, profilePictureUrl: true },
        });

        // Emit to callee's user room
        this.io.to(`user_${calleeId}`).emit('webrtc_incoming_call', {
          callId,
          callerId: userId,
          callerName: caller?.displayName || caller?.username || 'Unknown',
          callerAvatar: caller?.profilePictureUrl,
          type,
        });

        logger.info(`[WebRTC] Call initiated: ${callId} — user ${userId} -> ${calleeId} (${type})`);
      } catch (err) {
        logger.error({ err }, '[WebRTC] call_initiate error');
        socket.emit('webrtc_call_error', { message: 'Failed to initiate call' });
      }
    });

    // ── 2. CALL OFFER — SDP offer from caller → callee ───────────────────
    // Offer, answer, ICE candidates and media state are relayed only to the
    // other party of a call the sender is in (_peerOf). They went to
    // whatever `to` the client named, so anyone could push SDP offers and
    // ICE candidates (and with them their network addresses) at any user.
    socket.on('webrtc_call_offer', (data) => {
      const { callId, sdp } = data || {};
      const to = this._peerOf(callId, userId);
      if (!to || !sdp) return;
      this.io.to(`user_${to}`).emit('webrtc_call_offer', {
        callId, from: userId, sdp,
      });
    });

    // ── 3. CALL ANSWER — SDP answer from callee → caller ──────────────────
    socket.on('webrtc_call_answer', async (data) => {
      const { callId, sdp } = data || {};
      const to = this._peerOf(callId, userId);
      if (!to || !sdp) return;

      // Only the callee's answer accepts a ringing call.
      const call = this.activeCalls.get(callId);
      if (call && call.status === 'RINGING' && call.calleeId === userId) {
        call.status = 'ACCEPTED';
        call.startedAt = new Date();

        this.prisma.callLog.update({
          where: { id: callId },
          data: { status: 'ACCEPTED', startedAt: new Date() },
        }).catch(err => logger.error({ err }, '[WebRTC] Failed to update call log on answer'));
      }

      this.io.to(`user_${to}`).emit('webrtc_call_answer', {
        callId, from: userId, sdp,
      });
      logger.info(`[WebRTC] Call answered: ${callId}`);
    });

    // ── 4. CALL REJECT — callee declines the call ────────────────────────
    socket.on('webrtc_call_reject', async (data) => {
      const { callId, reason } = data || {};
      // Only a party to the call rejects it, and the notice goes to the
      // other party: anyone could end anyone's call by its id, and send
      // "rejected" to any user.
      const call = this.activeCalls.get(callId);
      if (!call || (call.callerId !== userId && call.calleeId !== userId)) return;
      const to = call.callerId === userId ? call.calleeId : call.callerId;
      {
        this.prisma.callLog.update({
          where: { id: callId },
          data: { status: 'REJECTED' },
        }).catch(err => logger.error({ err }, '[WebRTC] Failed to update call log on reject'));
        this._cleanupCall(callId);
      }

      this.io.to(`user_${to}`).emit('webrtc_call_rejected', {
        callId, reason: reason || 'declined',
      });
      logger.info(`[WebRTC] Call rejected: ${callId}`);
    });

    // ── 5. ICE CANDIDATE — relay ICE candidates between peers ────────────
    socket.on('webrtc_ice_candidate', (data) => {
      const { callId, candidate } = data || {};
      const to = this._peerOf(callId, userId);
      if (!to || !candidate) return;
      this.io.to(`user_${to}`).emit('webrtc_ice_candidate', {
        callId, from: userId, candidate,
      });
    });

    // ── 6. CALL END — either party terminates the call ──────────────────
    socket.on('webrtc_call_end', async (data) => {
      const { callId } = data || {};
      // Only a party to the call ends it, and the notice goes to the other
      // party (see webrtc_call_reject).
      const call = this.activeCalls.get(callId);
      if (!call || (call.callerId !== userId && call.calleeId !== userId)) return;
      const to = call.callerId === userId ? call.calleeId : call.callerId;
      {
        const now = new Date();
        const duration = call.startedAt ? Math.floor((now - call.startedAt) / 1000) : 0;

        this.prisma.callLog.update({
          where: { id: callId },
          data: { status: 'ENDED', endedAt: now, durationSec: duration },
        }).catch(err => logger.error({ err }, '[WebRTC] Failed to update call log on end'));

        this._cleanupCall(callId);
      }

      if (to) {
        this.io.to(`user_${to}`).emit('webrtc_call_ended', { callId });
      }
      logger.info(`[WebRTC] Call ended: ${callId}`);
    });

    // ── 7. CALL QUALITY METRICS — sent at end of call ───────────────────
    socket.on('webrtc_call_metrics', async (data) => {
      const { callId, packetsLost, jitterMs, roundTripMs, audioBitrate, videoBitrate } = data || {};
      if (!callId) return;

      // Metrics arrive after the call has ended (and left activeCalls), so
      // the party check is in the write: only a call the sender was in. Any
      // user could overwrite any call's metrics by its id.
      this.prisma.callLog.updateMany({
        where: { id: callId, OR: [{ callerId: userId }, { calleeId: userId }] },
        data: {
          packetsLost: packetsLost || 0,
          jitterMs: jitterMs || 0,
          roundTripMs: roundTripMs || 0,
          audioBitrate: audioBitrate || 0,
          videoBitrate: videoBitrate || 0,
        },
      }).catch(err => logger.error({ err }, '[WebRTC] Failed to save call metrics'));
    });

    // ── 8. MEDIA STATE — mute/unmute/video toggle notifications ────────
    socket.on('webrtc_media_state', (data) => {
      const { callId, audioEnabled, videoEnabled } = data || {};
      const to = this._peerOf(callId, userId);
      if (!to) return;
      this.io.to(`user_${to}`).emit('webrtc_media_state', {
        callId, from: userId, audioEnabled, videoEnabled,
      });
    });
  }

  // The other party of call callId when userId is one of its two parties;
  // otherwise null.
  _peerOf(callId, userId) {
    const call = callId != null ? this.activeCalls.get(callId) : null;
    if (!call) return null;
    if (call.callerId === userId) return call.calleeId;
    if (call.calleeId === userId) return call.callerId;
    return null;
  }

  _cleanupCall(callId) {
    const call = this.activeCalls.get(callId);
    if (call) {
      this.userCallMap.delete(call.callerId);
      this.userCallMap.delete(call.calleeId);
    }
    this.activeCalls.delete(callId);
  }

  handleDisconnect(userId) {
    const callId = this.userCallMap.get(userId);
    if (!callId) return;

    const call = this.activeCalls.get(callId);
    if (call) {
      const otherUserId = call.callerId === userId ? call.calleeId : call.callerId;
      const now = new Date();
      const duration = call.startedAt ? Math.floor((now - call.startedAt) / 1000) : 0;

      this.io.to(`user_${otherUserId}`).emit('webrtc_call_ended', { callId, reason: 'disconnect' });

      this.prisma.callLog.update({
        where: { id: callId },
        data: {
          status: call.status === 'RINGING' ? 'MISSED' : 'ENDED',
          endedAt: now,
          durationSec: duration,
        },
      }).catch(err => logger.error({ err }, '[WebRTC] Failed to update call log on disconnect'));

      this._cleanupCall(callId);
      logger.info(`[WebRTC] User ${userId} disconnected during call ${callId}`);
    }
  }
}

module.exports = WebRTCSocketService;
