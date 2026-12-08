// controllers/chatPreferenceController.js
// =============================================================================
// Chat mute and archive (2026-12-08): each person's own choice for one
// conversation. See services/chatPreferenceService.js.
//
//   PUT /api/friends/:friendshipId/chat-preferences
//   PUT /api/group-chats/:id/chat-preferences
//
// Body { muted?: boolean, archived?: boolean } (at least one). Answers
// { success: true, muted, archived }. A conversation the caller is not part
// of answers 404 CONVERSATION_NOT_FOUND, the same as one that does not exist.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const {
    ChatPreferenceError,
    parsePreferenceBody,
    setPreference,
} = require('../services/chatPreferenceService');

const notFound = () => new ChatPreferenceError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');

function fail(res, err, where) {
    if (err instanceof ChatPreferenceError) {
        return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    }
    logger.error({ err }, `[chatPreference] ${where} error`);
    return res.status(500).json({ success: false, message: 'Could not save this chat setting.' });
}

// PUT /api/friends/:friendshipId/chat-preferences
exports.setFriendChatPreferences = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const patch = parsePreferenceBody(req.body);
        const friendshipId = String(req.params.friendshipId || '');

        const friendship = await prisma.friendship.findUnique({
            where: { id: friendshipId },
            select: { requesterId: true, addresseeId: true, status: true },
        });
        if (!friendship || friendship.status !== 'ACCEPTED'
            || (friendship.requesterId !== userId && friendship.addresseeId !== userId)) {
            throw notFound();
        }

        const flags = await setPreference(prisma, userId, { friendshipId }, patch);
        return res.status(200).json({ success: true, ...flags });
    } catch (err) {
        return fail(res, err, 'friend');
    }
};

// PUT /api/group-chats/:id/chat-preferences
exports.setGroupChatPreferences = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const patch = parsePreferenceBody(req.body);
        const groupId = String(req.params.id || '');

        const member = await prisma.groupMember.findUnique({
            where: { groupId_userId: { groupId, userId } },
            select: { removedAt: true },
        });
        if (!member || member.removedAt) throw notFound();

        const flags = await setPreference(prisma, userId, { groupId }, patch);
        return res.status(200).json({ success: true, ...flags });
    } catch (err) {
        return fail(res, err, 'group');
    }
};
