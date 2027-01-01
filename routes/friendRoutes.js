// routes/friendRoutes.js
// =============================================================================
// AZAMAN V3 — SOCIAL FRIEND SYSTEM ROUTES
//
// Mounts all friend-related endpoints under /api/friends
// Includes: user search, friend requests, friend list, direct messaging,
// and peer-to-peer transfers.
// =============================================================================

const logger = require('../src/config/logger');
const { requireKyc } = require('../middleware/requireKyc');
const express = require('express');
const router = express.Router();
const authMiddleware = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const friendController = require('../controllers/friendController');
const directMessageController = require('../controllers/directMessageController');
const chatProfileController = require('../controllers/chatProfileController');
const peerTransferController = require('../controllers/peerTransferController');
const chatPreferenceController = require('../controllers/chatPreferenceController');
const chatTimerController = require('../controllers/chatTimerController');

const { externalPaymentsOnly } = require('../middleware/externalPaymentsOnly');
const protect = authMiddleware.protect;
const { require2FA } = require('../middleware/require2FA');
const { idempotency } = require('../middleware/idempotency');

// =============================================================================
// USER DISCOVERY
// =============================================================================
router.get('/search', protect, friendController.searchUsers);
router.get('/profile/:userId', protect, friendController.getFriendProfile);

// =============================================================================
// FRIEND REQUESTS
// =============================================================================
router.post('/request', protect, friendController.sendFriendRequest);
router.get('/requests', protect, friendController.getPendingRequests);
router.get('/requests/sent', protect, friendController.getSentRequests);
router.put('/request/:id/accept', protect, friendController.acceptFriendRequest);
router.put('/request/:id/reject', protect, friendController.rejectFriendRequest);

// =============================================================================
// FRIENDS LIST
// =============================================================================
router.get('/', protect, friendController.getFriends);
router.delete('/:id', protect, friendController.removeFriend);

// =============================================================================
// DIRECT MESSAGING — CONVERSATION LIST + START CHAT
// (Phase 11.0 — canonical conversation endpoints for the Messages Hub)
// =============================================================================
router.get('/chat/conversations', protect, directMessageController.getConversations);
router.post('/chat/start', protect, directMessageController.startConversation);

// =============================================================================
// DIRECT MESSAGING — MESSAGE CRUD
// =============================================================================
router.get('/chat/unread-count', protect, directMessageController.getUnreadCount);
router.get('/chat/:friendshipId/messages', protect, directMessageController.getMessages);
router.post('/chat/:friendshipId/messages', protect, directMessageController.sendMessage);
router.put('/chat/:friendshipId/read', protect, directMessageController.markAsRead);
router.patch('/chat/messages/:messageId/link-preview', protect, directMessageController.updateLinkPreview);
router.get('/chat/:friendshipId/info', protect, directMessageController.getConversationInfo);
router.put('/chat/messages/:id/edit', protect, directMessageController.editMessage);
router.delete('/chat/messages/:id', protect, directMessageController.deleteMessage);
router.post('/chat/messages/:id/react', protect, directMessageController.reactToMessage);

// =============================================================================
// CHAT PROFILE + VAULT (Phase UI-5) + TRUST METRICS (Phase UI-6)
// =============================================================================
router.post('/:friendshipId/phone-reminder', protectActive, require('../controllers/memberNoticeController').remindFriend);
router.get('/:friendshipId/profile', protect, chatProfileController.getProfile);
router.patch('/:friendshipId/nickname', protect, chatProfileController.setNickname);
router.get('/:friendshipId/media', protect, chatProfileController.getMedia);
router.get('/:friendshipId/docs-links', protect, chatProfileController.getDocsAndLinks);
router.get('/:friendshipId/receipts', protect, chatProfileController.getReceipts);
router.get('/:friendshipId/trust-metrics', protect, chatProfileController.getTrustMetrics);
// Mute / archive this chat for the caller only (2026-12-08). Two segments with
// a fixed second one, so it never meets DELETE /:id or the /chat/... routes.
router.put('/:friendshipId/chat-preferences', protect, chatPreferenceController.setFriendChatPreferences);
// How long new messages stay in this chat, for both friends.
router.put('/:friendshipId/disappearing', protectActive, chatTimerController.setFriendTimer);

// =============================================================================
// PEER TRANSFERS
// =============================================================================
router.post('/transfer/send', protect, externalPaymentsOnly, requireKyc('p2p'), require2FA(), idempotency({ failurePolicy: 'RELEASE', releaseOn4xx: true }), peerTransferController.sendFunds);
router.post('/transfer/request', protect, externalPaymentsOnly, peerTransferController.requestFunds);
router.get('/transfer/pending', protect, peerTransferController.getPendingTransferRequests);
router.get('/transfer/history/:friendshipId', protect, peerTransferController.getTransferHistory);
router.get('/transfer/:id', protect, peerTransferController.getTransferDetails);
// Fulfilling a request debits the payer, so it carries the same second factor
// as /transfer/send. Without it, anyone holding a payer's session could raise a
// request from their own account and fulfil it as the payer. Replay safety comes
// from the request's own single-winner PENDING -> COMPLETED claim.
router.put('/transfer/:id/fulfill', protect, externalPaymentsOnly, requireKyc('p2p'), require2FA(), peerTransferController.fulfillTransferRequest);
router.put('/transfer/:id/decline', protect, peerTransferController.declineTransferRequest);

module.exports = router;
