// controllers/chatTimerController.js
// =============================================================================
// The disappearing timer of a chat, for everybody in it
// (services/chat/disappearing.js).
//
//   PUT /api/friends/:friendshipId/disappearing
//   PUT /api/group-chats/:id/disappearing
//
// Body { seconds: number | 0 }. Answers { success: true, seconds: number | null }.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { ChatTimerError, readChoice, setFriendTimer, setGroupTimer } = require('../services/chat/disappearing');

const handler = (set) => async (req, res) => {
    try {
        const seconds = readChoice(req.body);
        const services = { prisma: req.app.get('prisma'), io: req.app.get('socketio') };
        return res.json({ success: true, ...await set(services, req, seconds) });
    } catch (err) {
        if (err instanceof ChatTimerError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, '[chatTimer] not saved');
        return res.status(500).json({ success: false, message: 'Not changed. Try again.' });
    }
};

exports.setFriendTimer = handler((services, req, seconds) =>
    setFriendTimer(services, { friendshipId: String(req.params.friendshipId), userId: req.user.id, seconds }));
exports.setGroupTimer = handler((services, req, seconds) =>
    setGroupTimer(services, { groupId: String(req.params.id), userId: req.user.id, seconds }));
