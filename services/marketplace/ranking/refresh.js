// services/marketplace/ranking/refresh.js
// =============================================================================
// Keeps the feed's figures up to date (src/workers/index.js calls it). Does
// nothing while the browsing switch is off, so a server that does not use the
// feed does no work for it.
//
//   often   ItemFigures: every 15 minutes, only changed rows are written
//   daily   ItemPair, and feeds nobody can scroll any more are deleted
//
// Two runs at once would only do the same work twice; a lock keeps it to one.
// =============================================================================
'use strict';

const logger = require('../../../src/config/logger');
const { refreshFigures, refreshPairs } = require('./itemFigures');
const { deleteOld } = require('./rankedList');

const LOCK = 7_240_024;             // any number no other advisory lock uses
const switchedOn = () => String(process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED || '').toLowerCase() === 'true';

// The work runs inside one transaction, which holds the lock and lets it go.
async function alone(prisma, work) {
    return prisma.$transaction(async (tx) => {
        const [{ mine }] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(${LOCK}::bigint) AS mine`;
        return mine ? work(tx) : null;
    }, { timeout: 5 * 60 * 1000, maxWait: 10_000 });
}

async function often(prisma, now = new Date()) {
    if (!switchedOn()) return null;
    const done = await alone(prisma, (tx) => refreshFigures(tx, now));
    if (done) logger.info(done, '[item-figures] refreshed');
    return done;
}

async function daily(prisma, now = new Date()) {
    const { count } = await deleteOld(prisma, now);
    if (!switchedOn()) return { feeds: count };
    const pairs = await alone(prisma, (tx) => refreshPairs(tx, now));
    logger.info({ feeds: count, pairs: pairs?.written ?? null }, '[item-pairs] refreshed');
    return { feeds: count, pairs: pairs?.written ?? null };
}

module.exports = { often, daily };
