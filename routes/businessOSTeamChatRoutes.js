// routes/businessOSTeamChatRoutes.js
// =============================================================================
// Private team chat, mounted under /api/business-os ahead of businessOSRoutes
// (whose GET /employees/:id would otherwise answer /employees/team).
//
//   GET  /employees/team                      { canChat, members }: the people the caller may reach
//   GET  /employees/team/inbox                { canChat, conversations } across the caller's businesses
//   GET  /employees/team/unread               { canChat, unreadCount, businesses: [{ businessId, unreadCount }] }
//   GET  /employees/team/:memberId/messages   the newest 50, oldest first
//   POST /employees/team/:memberId/messages   { text, requestId }
//   POST /employees/team/:memberId/read       { messageId }: the newest incoming message shown; answers { unreadCount }
//
// No permission key is needed: working at the business is the right, and
// services/businessOS/teamChatService checks it for both people every time.
// Staff read and write messages only while clocked in at that business (403
// NOT_ON_DUTY); the list of people stays open off duty with canChat false.
// The business is the one named by the x-azaman-business header (or ?workplace=),
// else the caller's default one, resolved as everywhere else. An admin looking
// in on a business is refused: these messages belong to the two people only.
// The inbox and the unread counts cover every business the caller owns or is
// clocked in at, so they take no business. Off duty a count is null, not 0.
// Only POST .../read marks messages read, and the sender is never told.
// =============================================================================
'use strict';

const express = require('express');
const { protectActive } = require('../middleware/banGuardMiddleware');
const refuseStickers = require('../middleware/refuseStickers');
const { resolveBusinessContext } = require('../middleware/requirePermission');
const { isAdminLookingIn } = require('../services/testingBusiness');
const { testingOwnerId } = require('../services/businessActor');
const { requestedBusinessIdOf, BUSINESS_HEADER } = require('../services/businessSelection');
const { TeamChatService, TeamChatError } = require('../services/businessOS/teamChatService');
const logger = require('../src/config/logger');

const router = express.Router();

// A named business that cannot be used is refused, never replaced by a default.
function requestedBusiness(req) {
    const headerSent = req.headers[BUSINESS_HEADER] !== undefined;
    const fromHeader = requestedBusinessIdOf(req);
    const raw = req.query.workplace;
    const fromQuery = typeof raw === 'string' ? raw.trim() : null;
    if ((headerSent && !fromHeader)
        || (raw !== undefined && (!fromQuery || fromQuery.length > 64))
        || (fromHeader && fromQuery && fromHeader !== fromQuery)) {
        throw new TeamChatError(400, 'INVALID_WORKPLACE', 'Name one workplace.');
    }
    return fromHeader || fromQuery;
}

const notAllowed = () => { throw new TeamChatError(403, 'BUSINESS_NOT_ALLOWED', 'You do not work at this business.'); };

// Who is chatting. An admin working in one of Azaman's own testing businesses
// speaks as its owner (there is no employee row for them); every other admin
// scope is refused before this (handle, below).
const speaker = async (req) => (req.adminBusinessScope
    ? (await testingOwnerId(req.app.get('prisma'), req)) ?? notAllowed()
    : req.user.id);

async function atBusiness(req) {
    const userId = await speaker(req);
    if (req.adminBusinessScope) {
        return { businessProfileId: req.adminBusinessScope.businessProfileId, userId, memberId: req.params.memberId };
    }
    const context = await resolveBusinessContext(req.app.get('prisma'), req.user, { requestedBusinessId: requestedBusiness(req) });
    if (!context) notAllowed();
    return { businessProfileId: context.businessProfileId, userId, memberId: req.params.memberId };
}

const handle = (action) => async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        if (isAdminLookingIn(req)) {
            throw new TeamChatError(403, 'TEAM_CHAT_PRIVATE', 'Team messages are private to the people in them.');
        }
        const body = await action(new TeamChatService(req.app.get('prisma')), req);
        return res.json({ success: true, ...body });
    } catch (err) {
        if (err instanceof TeamChatError) {
            return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
        }
        // A database error can quote the message, so only its name and code are logged.
        logger.error({ errName: err && err.name, errCode: err && err.code }, '[teamChat] request failed');
        return res.status(500).json({ success: false, code: 'TEAM_CHAT_FAILED', message: 'Team chat is unavailable right now.' });
    }
};

router.get('/employees/team', protectActive, handle(async (chat, req) => chat.listMembers(await atBusiness(req))));

router.get('/employees/team/inbox', protectActive, handle(async (chat, req) => chat.listInbox({ userId: await speaker(req) })));

router.get('/employees/team/unread', protectActive, handle(async (chat, req) => chat.unreadCounts({ userId: await speaker(req) })));

router.post('/employees/team/:memberId/read', protectActive, handle(async (chat, req) => chat.markRead({
    ...(await atBusiness(req)), messageId: (req.body || {}).messageId,
})));

router.get('/employees/team/:memberId/messages', protectActive, handle(async (chat, req) => ({ messages: await chat.listMessages(await atBusiness(req)) })));

router.post('/employees/team/:memberId/messages', protectActive, refuseStickers, handle(async (chat, req) => {
    const { text, requestId } = req.body || {};
    return { message: await chat.sendMessage({ ...(await atBusiness(req)), text, requestId }) };
}));

module.exports = router;
