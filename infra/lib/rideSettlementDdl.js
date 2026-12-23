// infra/lib/rideSettlementDdl.js
// =============================================================================
// Ride: when an arrived trip pays out (2026-12-08).
//
//   • GlobalSettings."rideArrivalMinMinutes" INTEGER NOT NULL DEFAULT 10: a
//     coach cannot be marked arrived sooner than this after it left.
//   • GlobalSettings."rideSettleDelayMinutes" INTEGER NOT NULL DEFAULT 60: a
//     conductor's Arrived pays nobody; the trip settles this long after the
//     arrival unless a manager settles it sooner.
//
// Both are admin-settable (PUT /api/admin/settings). Applied by
// infra/install-business-os-overlay.js, which runs in the release chain AND at
// every boot. Each step reads the catalogue first, so on a converged database
// nothing here takes a lock; a step that does alter the table waits at most
// LOCK_TIMEOUT. A constant default is added without rewriting the table.
// Names match what `prisma db push` gives the same schema. Same DDL as
// prisma/migrations/20261208210000_ride_settlement_timing.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const RIDE_SETTLEMENT_DDL = Object.freeze([
    `DO $$ BEGIN
    IF ${columnMissing('GlobalSettings', 'rideArrivalMinMinutes')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "GlobalSettings" ADD COLUMN "rideArrivalMinMinutes" INTEGER NOT NULL DEFAULT 10;
    END IF;
  END $$;`,

    `DO $$ BEGIN
    IF ${columnMissing('GlobalSettings', 'rideSettleDelayMinutes')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "GlobalSettings" ADD COLUMN "rideSettleDelayMinutes" INTEGER NOT NULL DEFAULT 60;
    END IF;
  END $$;`,
]);

module.exports = { RIDE_SETTLEMENT_DDL };
