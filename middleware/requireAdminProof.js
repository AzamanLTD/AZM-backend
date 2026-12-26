// middleware/requireAdminProof.js
// =============================================================================
// The gravest acts of the admin portal ask once more who is at the keyboard
// (services/signIn/adminProof). Runs after the act's own right was checked, so
// nobody is asked for an act they may not do.
//
// The refusal is a 403, not a 401: the sign-in is fine, and the portal would
// treat a 401 as one that ended. It says how this account can answer.
//
// `when` limits it to some requests of a route: (req) => boolean.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const adminProof = require('../services/signIn/adminProof');

function requireAdminProof({ when } = {}) {
    const gate = async (req, res, next) => {
        if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
        if (when && !when(req)) return next();
        if (adminProof.holds(req.headers['x-admin-proof'], req.user)) return next();
        let ways = [];
        try {
            ways = await adminProof.waysFor(req.app.get('prisma'), req.user.id);
        } catch (err) {
            logger.error({ err }, '[admin-proof] could not read how this account signs in');
        }
        return res.status(403).json({
            success: false,
            code: 'ADMIN_PROOF_REQUIRED',
            message: 'Confirm it is you first. Nothing was changed.',
            ways,
        });
    };
    // Read by __tests__/grave-acts-ask-again.test.js.
    gate.adminProof = true;
    return gate;
}

module.exports = { requireAdminProof };
