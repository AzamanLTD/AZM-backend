// services/presence/presenceFlag.js
// =============================================================================
// GlobalSettings.presenceEnabled — the Presence rollout switch.
//
// The Prisma client ignores the column (@ignore in schema.prisma), so a
// database where infra/lib/presenceDdl.js has not run yet still serves every
// other GlobalSettings read. This reads the column with raw SQL on each call
// (flipping it takes effect at once) and fails CLOSED: no row, no column, or
// any error reads as OFF.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');

async function isPresenceEnabled(prisma) {
    try {
        const rows = await prisma.$queryRawUnsafe(
            'SELECT "presenceEnabled" AS "enabled" FROM "GlobalSettings" ORDER BY "id" ASC LIMIT 1',
        );
        return Array.isArray(rows) && rows.length > 0 && rows[0].enabled === true;
    } catch (err) {
        logger.warn({ err: err && err.message }, '[presence] presenceEnabled could not be read; presence stays off');
        return false;
    }
}

function disabledError() {
    const err = new Error('Presence is not switched on.');
    err.httpStatus = 404;
    err.code = 'PRESENCE_DISABLED';
    return err;
}

module.exports = { isPresenceEnabled, disabledError };
