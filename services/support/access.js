// services/support/access.js — who may work at the support desk.
//
// Two ways in:
//   - a SupportAgent: an ordinary account given this one right by an admin.
//     The admin portal signs them in with a token marked `scope: 'support'`,
//     and middleware/authMiddleware.js refuses that token on every route but
//     the desk's own (routes/supportDeskRoutes.js);
//   - an admin whose role holds the permission `support.desk`.
// Both are read from the database on every request, so removing the right
// takes effect at once.
'use strict';

const logger = require('../../src/config/logger');
const { ACTIVE_ACCOUNT } = require('../teamBadgeService');
const { resolveEffectiveAdminRole, checkAdminPermission } = require('../../controllers/adminRbacController');

const SUPPORT_SCOPE = 'support';
const DESK_PERMISSION = 'support.desk';

/** The active account that holds the support right, or null. */
async function supportAccount(prisma, userId) {
    // A server without the table has nobody at its desk.
    if (!prisma?.supportAgent || !Number.isInteger(userId)) return null;
    try {
        const agent = await prisma.supportAgent.findFirst({
            where: { userId, user: ACTIVE_ACCOUNT },
            select: { user: { select: { id: true, username: true, displayName: true, role: true, tokenVersion: true } } },
        });
        return agent ? agent.user : null;
    } catch (err) {
        if (err?.code === 'P2021') return null;
        throw err;
    }
}

async function mayWorkAtDesk(prisma, userId) {
    if (await supportAccount(prisma, userId)) return true;
    const role = await resolveEffectiveAdminRole(prisma, userId);
    return Boolean(role && checkAdminPermission({ id: userId, role }, DESK_PERMISSION));
}

/** Runs after `protectDesk`. */
async function deskOnly(req, res, next) {
    try {
        // A token from the app is not a desk session, even for a support person:
        // the desk is reached through the admin portal's sign-in.
        const deskSession = req.user?.scope === SUPPORT_SCOPE || req.user?.role === 'ADMIN';
        if (deskSession && await mayWorkAtDesk(req.app.get('prisma'), req.user.id)) return next();
        return res.status(403).json({ success: false, code: 'SUPPORT_RIGHT_REQUIRED', message: 'You do not have the support right.' });
    } catch (err) {
        logger.error({ err }, '[support] could not check the support right');
        return res.status(503).json({ success: false, message: 'Authorization check unavailable. Try again.' });
    }
}

module.exports = { SUPPORT_SCOPE, DESK_PERMISSION, supportAccount, deskOnly };
