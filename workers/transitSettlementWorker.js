// workers/transitSettlementWorker.js
// =============================================================================
// Ride: a trip the conductor marked arrived settles once its wait is over.
//
// A conductor's Arrived records metadata.settleAfter (the arrival plus
// GlobalSettings.rideSettleDelayMinutes) and pays nobody. Every five minutes
// this sweep settles each arrived trip whose settleAfter has passed and that
// nobody has settled yet (metadata.settlement absent): a manager who settled
// sooner, or a trip settled by an earlier sweep, is skipped. Settling is
// services/transitTripSettlement.settleTrip, which is safe to repeat, so two
// sweeps meeting on one trip pay nobody twice.
//
// Registered in src/workers/index.js as scheduler job 'transit-settlements'.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');

const BATCH = 25;

const sweepDueTripSettlements = async (prisma, { now = Date.now() } = {}) => {
    const due = await prisma.$queryRaw`SELECT "id", "businessProfileId" FROM "TransitTrip"
        WHERE "status" = 'ARRIVED'
          AND "metadata"->>'settleAfter' IS NOT NULL
          AND ("metadata"->>'settleAfter')::timestamptz <= ${new Date(now)}
          AND "metadata"->'settlement' IS NULL
        ORDER BY ("metadata"->>'settleAfter')::timestamptz ASC
        LIMIT ${BATCH}`;
    const { settleTrip } = require('../services/transitTripSettlement');
    const results = { due: due.length, settled: 0, failed: 0 };
    for (const trip of due) {
        try {
            // eslint-disable-next-line no-await-in-loop
            await settleTrip(prisma, { tripId: trip.id, businessProfileId: trip.businessProfileId, now });
            results.settled += 1;
        } catch (err) {
            results.failed += 1;
            logger.warn({ err: err.message, tripId: trip.id }, '[transitSettlementWorker] trip not settled');
        }
    }
    return results;
};

module.exports = { sweepDueTripSettlements };
