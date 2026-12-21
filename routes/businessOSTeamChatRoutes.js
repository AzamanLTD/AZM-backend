// routes/businessOSTeamChatRoutes.js
// =============================================================================
// Private team chat, mounted under /api/business-os ahead of businessOSRoutes
// (whose GET /employees/:id would otherwise answer /employees/team).
//
//   GET  /employees/team                      people the caller may message
//   GET  /employees/team/:memberId/messages   the newest 50, oldest first
//   POST /employees/team/:memberId/messages   { text, requestId }
//
// No permission key is needed: working at the business is the right, and
// services/businessOS/teamChatService checks it for both people every time.
// The business is the one named by the x-azaman-business header (or ?workplace=),
// else the caller's default one, resolved as everywhere else. An admin looking
// in on a business is refused: these messages belong to the two people only.
// =============================================================================
'use strict';

const express = require('express');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { resolveBusinessContext } = require('../middleware/requirePermission');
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

const handle = (action) => async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        if (req.adminBusinessScope) {
            throw new TeamChatError(403, 'TEAM_CHAT_PRIVATE', 'Team messages are private to the people in them.');
        }
        const prisma = req.app.get('prisma');
        const context = await resolveBusinessContext(prisma, req.user, { requestedBusinessId: requestedBusiness(req) });
        if (!context) throw new TeamChatError(403, 'BUSINESS_NOT_ALLOWED', 'You do not work at this business.');
        const body = await action(new TeamChatService(prisma), {
            businessProfileId: context.businessProfileId,
            userId: req.user.id,
            memberId: req.params.memberId,
        }, req);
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

router.get('/employees/team', protectActive, handle(async (chat, who) => ({ members: await chat.listMembers(who) })));

router.get('/employees/team/:memberId/messages', protectActive, handle(async (chat, who) => ({ messages: await chat.listMessages(who) })));

router.post('/employees/team/:memberId/messages', protectActive, handle(async (chat, who, req) => {
    const { text, requestId } = req.body || {};
    return { message: await chat.sendMessage({ ...who, text, requestId }) };
}));

module.exports = router;
